/**
 * Replays - record a local match as (seed + setup + input commands) and
 * play it back by re-running the simulation.
 *
 * Why this works: a local game is fully deterministic. The map, wind,
 * weapon spread, crates and CPU decisions all come from RNG streams seeded
 * by the match seed (Game.start), the world steps at a fixed dt, and every
 * human input reaches the simulation through InputManager.dispatch() as a
 * small command. So a replay only stores the setup and the commands with
 * the frame they arrived on; playback feeds each command back in right
 * before that frame and the match unfolds exactly as it did.
 *
 * Multiplayer matches are not recorded here: their command log belongs to
 * the LockstepSession, whose host can also repair a drifted client mid-match
 * (StateSync), and a plain re-run of the commands would miss those repairs.
 */

import { log } from '../utils/Logger.js';

export const REPLAY_FORMAT = 'koala-replay';
// 2: December 2026 bug-fix pass changed the simulation (gun gravity, pooled
// projectiles, physics landings, AI search, ...): version-1 recordings would
// play out differently, so they're refused instead of shown wrong.
// 3: input is held while a koala self-destructs, fuses are per team, turns
// with a slow fuse retreat once, delayed actions run in order.
export const REPLAY_VERSION = 3;

// Compact command encoding: [frame, code, ...args]
const ENCODE = {
    press: (c) => ['p', c.a],
    release: (c) => ['r', c.a],
    pmove: (c) => ['m', c.x, c.y],
    pdown: (c) => ['d', c.x, c.y],
    pup: () => ['u'],
    rdown: () => ['R'],
    sel: (c) => ['s', c.id]
};
const DECODE = {
    p: (e) => ({ t: 'press', a: e[2] }),
    r: (e) => ({ t: 'release', a: e[2] }),
    m: (e) => ({ t: 'pmove', x: e[2], y: e[3] }),
    d: (e) => ({ t: 'pdown', x: e[2], y: e[3] }),
    u: () => ({ t: 'pup' }),
    R: () => ({ t: 'rdown' }),
    s: (e) => ({ t: 'sel', id: e[2] })
};

/**
 * Records the commands of a running local game.
 */
export class ReplayRecorder {
    constructor(game, meta = {}) {
        this.game = game;
        this.meta = meta;
        this.events = [];
    }

    record(cmd) {
        const enc = ENCODE[cmd.t];
        if (!enc) return;
        const frame = this.game.frame || 0;
        const entry = [frame, ...enc(cmd)];

        // Pointer moves only matter by their LAST value before a frame
        // (InputManager.updateAimFromPointer is threshold-free), so a burst
        // of mousemoves between two frames collapses into one entry
        const last = this.events[this.events.length - 1];
        if (entry[1] === 'm' && last && last[0] === frame && last[1] === 'm') {
            this.events[this.events.length - 1] = entry;
            return;
        }
        this.events.push(entry);
    }

    /** The finished replay object (call after the game ended or any time). */
    build(result = null) {
        const g = this.game;
        return {
            format: REPLAY_FORMAT,
            version: REPLAY_VERSION,
            id: `replay_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`,
            createdAt: new Date().toISOString(),
            title: this.meta.title || 'Match',
            mode: this.meta.mode || 'hotseat',
            seed: g.gameSeed,
            scheme: g.scheme,
            teamsConfig: g.options.teamsConfig || null,
            teamStyles: g.options.teamStyles || null,
            customMap: g.options.customMap || null,
            frames: g.frame,
            teams: g.teams.map(t => ({ name: t.name, color: t.color })),
            result: result ? {
                winner: result.winner ? { name: result.winner.name, color: result.winner.color } : null
            } : null,
            events: this.events
        };
    }
}

/**
 * Feeds a replay's commands into a game created from the replay's setup.
 * Game.update() calls beforeFrame(frame) at the start of every step.
 */
export class ReplayPlayer {
    constructor(game, replay) {
        this.game = game;
        this.replay = replay;
        this.events = replay.events || [];
        this.index = 0;
    }

    beforeFrame(frame) {
        const events = this.events;
        while (this.index < events.length && events[this.index][0] <= frame) {
            const e = events[this.index++];
            const dec = DECODE[e[1]];
            if (dec) this.game.inputManager.applyCommand(dec(e));
        }
    }

    get progress() {
        const total = this.replay.frames || 1;
        return Math.min(1, (this.game.frame || 0) / total);
    }
}

/** Validate an imported replay file. Returns an error string or null. */
export function validateReplay(data) {
    if (!data || typeof data !== 'object' || data.format !== REPLAY_FORMAT) return 'Not a Koala Artillery replay file.';
    if (!Number.isInteger(data.version) || data.version < 1) return 'Replay file is damaged.';
    if (data.version > REPLAY_VERSION) return 'This replay was made by a newer version of the game.';
    if (data.version < REPLAY_VERSION) return 'This replay was made by an older version of the game and can no longer be played back.';
    if (typeof data.id !== 'string' || !data.id) return 'Replay file is damaged.';
    if (!Number.isFinite(data.seed)) return 'Replay file is damaged.';
    if (!Array.isArray(data.events)) return 'Replay file is damaged.';
    for (const e of data.events) {
        if (!Array.isArray(e) || !Number.isInteger(e[0]) || e[0] < 0 || typeof e[1] !== 'string') {
            return 'Replay file is damaged.';
        }
    }
    if (data.frames !== undefined && !Number.isFinite(data.frames)) return 'Replay file is damaged.';
    return null;
}

/** The small part of a replay the list shows (no event payload). */
function replayMeta(r) {
    return {
        id: r.id,
        title: r.title,
        teams: (r.teams || []).map(t => ({ name: t.name, color: t.color })),
        result: r.result ? { winner: r.result.winner ? { name: r.result.winner.name } : null } : null,
        createdAt: r.createdAt,
        frames: r.frames,
        version: r.version,
        pinned: !!r.pinned
    };
}

/**
 * IndexedDB storage for saved replays. Separate database from the maps so
 * neither schema has to migrate for the other. Full replays live in
 * 'replays'; a small 'meta' record per replay feeds the list, so browsing
 * and pruning never load every event log.
 */
export class ReplayStore {
    static DB_NAME = 'koala_artillery_replays';
    static STORE = 'replays';
    static META = 'meta';
    static MAX_SAVED = 30;   // oldest auto-saved replays are pruned past this
    static _db = null;

    static _open() {
        if (this._db) return Promise.resolve(this._db);
        return new Promise((resolve, reject) => {
            let req;
            try {
                req = indexedDB.open(this.DB_NAME, 2);
            } catch (e) {
                reject(e); // restricted contexts (private mode, sandboxed frames)
                return;
            }
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                const tx = e.target.transaction;
                if (!db.objectStoreNames.contains(this.STORE)) {
                    db.createObjectStore(this.STORE, { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains(this.META)) {
                    const meta = db.createObjectStore(this.META, { keyPath: 'id' });
                    // v1 → v2: index the replays that already exist
                    tx.objectStore(this.STORE).openCursor().onsuccess = (ev) => {
                        const cur = ev.target.result;
                        if (!cur) return;
                        meta.put(replayMeta(cur.value));
                        cur.continue();
                    };
                }
            };
            req.onsuccess = (e) => {
                const db = e.target.result;
                // A closed / superseded connection must not be reused
                db.onclose = () => { if (this._db === db) this._db = null; };
                db.onversionchange = () => { db.close(); if (this._db === db) this._db = null; };
                this._db = db;
                resolve(db);
            };
            req.onerror = (e) => reject(e.target.error);
            req.onblocked = () => reject(new Error('Replay database is blocked by another tab'));
        });
    }

    static async _tx(stores, mode, fn) {
        const db = await this._open();
        return new Promise((resolve, reject) => {
            let tx;
            try {
                tx = db.transaction(stores, mode);
            } catch (e) {
                this._db = null; // connection went away under us
                reject(e);
                return;
            }
            const result = fn(tx);
            tx.oncomplete = () => resolve(result?.result ?? result);
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = (e) => reject(e.target.error || new Error('Transaction aborted'));
        });
    }

    static async save(replay) {
        try {
            await this._tx([this.STORE, this.META], 'readwrite', tx => {
                tx.objectStore(this.STORE).put(replay);
                tx.objectStore(this.META).put(replayMeta(replay));
            });
            await this.prune();
            log.debug('🎬 Replay saved:', replay.id);
        } catch (e) {
            console.warn('Failed to save replay:', e);
        }
    }

    /** Newest first. Each entry is the replay's metadata (see get()). */
    static async list() {
        try {
            const all = await this._tx(this.META, 'readonly', tx => tx.objectStore(this.META).getAll());
            return (all || []).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        } catch (e) {
            console.warn('Failed to list replays:', e);
            return [];
        }
    }

    /** The full replay (events included), or null. */
    static async get(id) {
        try {
            return (await this._tx(this.STORE, 'readonly', tx => tx.objectStore(this.STORE).get(id))) || null;
        } catch (e) {
            console.warn('Failed to load replay:', e);
            return null;
        }
    }

    static async setPinned(id, pinned) {
        try {
            await this._tx([this.STORE, this.META], 'readwrite', tx => {
                for (const name of [this.STORE, this.META]) {
                    const store = tx.objectStore(name);
                    const req = store.get(id);
                    req.onsuccess = () => {
                        if (req.result) store.put({ ...req.result, pinned: !!pinned });
                    };
                }
            });
        } catch (e) {
            console.warn('Failed to pin replay:', e);
        }
    }

    static async remove(id) {
        await this.removeMany([id]);
    }

    static async removeMany(ids) {
        if (ids.length === 0) return;
        try {
            await this._tx([this.STORE, this.META], 'readwrite', tx => {
                for (const id of ids) {
                    tx.objectStore(this.STORE).delete(id);
                    tx.objectStore(this.META).delete(id);
                }
            });
        } catch (e) {
            console.warn('Failed to delete replay:', e);
        }
    }

    static async prune() {
        const all = await this.list();
        const unpinned = all.filter(r => !r.pinned);
        // One transaction for the whole batch
        await this.removeMany(unpinned.slice(this.MAX_SAVED).map(r => r.id));
    }

    /** Download a replay as a .koalareplay file. */
    static download(replay) {
        const blob = new Blob([JSON.stringify(replay)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const date = (replay.createdAt || '').slice(0, 10);
        a.download = `${(replay.title || 'replay').replace(/[^a-z0-9]+/gi, '_')}_${date}.koalareplay`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        // Revoking right away can cancel the download in Firefox/Safari
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
}
