/**
 * RenderInterpolator - smooth motion on screens faster than the simulation.
 *
 * The world steps at a fixed 60 Hz, which looks uneven on 120/144 Hz
 * displays (and on 60 Hz ones whenever a frame lands between two steps).
 * Before each step the positions of everything that moves are noted; for a
 * frame drawn between two steps the entities are put part-way along, and
 * put back the moment the frame is drawn.
 *
 * Purely cosmetic: the simulation never sees an interpolated position.
 */

// A bigger jump than this in one step is a teleport / respawn, not motion
const SNAP_DISTANCE = 90;
const CAMERA_SNAP = 250;

export class RenderInterpolator {
    constructor() {
        this.slots = [];
        this.count = 0;
        this.cam = { x: 0, y: 0, zoom: 1, curX: 0, curY: 0, curZoom: 1, set: false };
        this.applied = false;
    }

    note(entity) {
        const slot = this.slots[this.count] ||
            (this.slots[this.count] = { entity: null, x: 0, y: 0, curX: 0, curY: 0 });
        slot.entity = entity;
        slot.x = entity.x;
        slot.y = entity.y;
        this.count++;
    }

    /** Remember where everything is, right before the world steps. */
    capture(game) {
        this.count = 0;
        for (const team of game.teams) {
            for (const k of team.koalas) this.note(k);
        }
        for (const p of game.projectiles) this.note(p);
        for (const p of game.particles) this.note(p);
        for (const f of game.firePatches) this.note(f);
        for (const d of game.oilDrums) this.note(d);
        for (const g of game.graves) this.note(g);
        for (const c of game.lootManager.crates) this.note(c);
        if (game.ropeState?.hook) this.note(game.ropeState.hook);

        // Entities that are gone must not be kept alive by a stale slot
        for (let i = this.count; i < this.slots.length && this.slots[i].entity; i++) {
            this.slots[i].entity = null;
        }

        const { cam } = this;
        cam.x = game.camera.x;
        cam.y = game.camera.y;
        cam.zoom = game.camera.zoom;
        cam.set = true;
    }

    /** Forget the noted positions (new match, camera moved by hand). */
    reset() {
        for (const slot of this.slots) slot.entity = null;
        this.count = 0;
        this.cam.set = false;
    }

    /** Move everything to `alpha` (0-1) of the way through the last step. */
    apply(game, alpha) {
        if (this.applied || !(alpha < 1)) return;
        this.applied = true;
        this.camera = game.camera;

        for (let i = 0; i < this.count; i++) {
            const slot = this.slots[i];
            const e = slot.entity;
            slot.curX = e.x;
            slot.curY = e.y;
            const dx = e.x - slot.x, dy = e.y - slot.y;
            if ((dx === 0 && dy === 0) || Math.abs(dx) > SNAP_DISTANCE || Math.abs(dy) > SNAP_DISTANCE) continue;
            e.x = slot.x + dx * alpha;
            e.y = slot.y + dy * alpha;
        }

        const { cam, camera } = this;
        cam.curX = camera.x;
        cam.curY = camera.y;
        cam.curZoom = camera.zoom;
        if (cam.set && Math.abs(camera.x - cam.x) < CAMERA_SNAP && Math.abs(camera.y - cam.y) < CAMERA_SNAP) {
            camera.x = cam.x + (camera.x - cam.x) * alpha;
            camera.y = cam.y + (camera.y - cam.y) * alpha;
            camera.zoom = cam.zoom + (camera.zoom - cam.zoom) * alpha;
        }
    }

    /** Put everything back where the simulation left it. */
    restore() {
        if (!this.applied) return;
        this.applied = false;
        for (let i = 0; i < this.count; i++) {
            const slot = this.slots[i];
            slot.entity.x = slot.curX;
            slot.entity.y = slot.curY;
        }
        this.camera.x = this.cam.curX;
        this.camera.y = this.cam.curY;
        this.camera.zoom = this.cam.curZoom;
    }
}
