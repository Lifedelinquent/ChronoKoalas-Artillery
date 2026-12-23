/**
 * Regression tests: one small scenario per bug that has bitten before.
 * Each drives a headless game through InputManager.dispatch, the way a
 * player would.
 */

import { createHeadlessGame, fingerprint } from './sim-harness.js';
import { FIXED_DT, DEFAULT_FUSE } from '../js/engine/GameConstants.js';
import { RenderInterpolator } from '../js/engine/RenderInterpolator.js';
import { defaultScheme } from '../js/utils/GameScheme.js';

// ---------------------------------------------------------------- helpers

/** A quiet two-team hotseat match: no hazards, no crates. */
async function hotseat(scheme = {}, options = {}) {
    const game = await createHeadlessGame({
        seed: 777,
        teamsConfig: [
            { name: 'A', color: 'red', koalaCount: 2 },
            { name: 'B', color: 'blue', koalaCount: 2 }
        ],
        scheme: { ...defaultScheme(), mineCount: 0, oilDrumCount: 0, crateDropChance: 0, ...scheme },
        ...options
    });
    return game;
}

const step = (game, frames) => { for (let i = 0; i < frames; i++) game.update(FIXED_DT); };

function until(game, condition, maxFrames = 6000) {
    let n = 0;
    while (!condition() && n < maxFrames) { game.update(FIXED_DT); n++; }
    if (n >= maxFrames) throw new Error('waited too long');
    return n;
}

const toAiming = (game) => until(game, () => game.phase === 'aiming');
const send = (game, ...cmds) => { for (const c of cmds) game.inputManager.dispatch(c); };
const press = (a) => ({ t: 'press', a });
const release = (a) => ({ t: 'release', a });

function toNextTurn(game) {
    const turn = game.turnManager.turnCounter;
    if (game.phase === 'aiming') game.turnManager.endTurn();
    until(game, () => game.turnManager.turnCounter !== turn && game.phase === 'aiming');
}

/** Wrap a scenario: builds the game, always destroys it, collects checks. */
function scenario(run, { scheme, options } = {}) {
    return async () => {
        const game = await hotseat(scheme, options);
        const failed = [];
        let checks = 0;
        const check = (ok, what) => { checks++; if (!ok) failed.push(what); };
        let note;
        try {
            toAiming(game);
            note = await run(game, check);
        } finally {
            game.destroy();
        }
        return {
            pass: failed.length === 0 && checks > 0,
            detail: failed.length ? 'failed: ' + failed.join('; ') : (note || `${checks} checks`)
        };
    };
}

// -------------------------------------------------------------- scenarios

const cameraCentred = scenario((game, check) => {
    for (const zoom of [0.8, 1.1, 2]) {
        game.camera.zoom = game.camera.userZoom = zoom;
        toNextTurn(game);
        const k = game.getCurrentKoala();
        const midX = game.camera.targetX + game.canvas.width / (2 * zoom);
        const midY = game.camera.targetY + game.canvas.height / (2 * zoom);
        check(Math.hypot(midX - k.x, midY - k.y) < 2, `off by ${Math.round(midX - k.x)},${Math.round(midY - k.y)} at ${zoom}x`);
    }
});

const cameraFollows = scenario((game, check) => {
    game.camera.zoom = game.camera.userZoom = 2;
    const k = game.getCurrentKoala();
    game.centerCameraOn(k.x, k.y);
    step(game, 120);
    // Carried through the air on a set path, so no hill can stop it early
    let worst = 0;
    const dir = k.x < game.worldWidth / 2 ? 1 : -1;
    const x0 = k.x, y0 = k.y;
    for (let i = 0; i < 250; i++) {
        k.x = x0 + dir * 2 * i;
        k.y = 200;
        k.vx = k.vy = 0;
        step(game, 1);
        worst = Math.max(worst, Math.abs((k.x - game.camera.x) * 2 - game.canvas.width / 2));
    }
    check(Math.abs(k.x - x0) > 400, 'the koala did not get far enough to tell');
    check(worst < game.canvas.width * 0.25, `koala drifted ${Math.round(worst)} px from the middle`);
    // ...but looking around while standing still is left alone
    k.x = x0;
    k.y = y0;
    step(game, 60);
    game.inputManager.panCamera(300, 0);
    const target = game.camera.targetX;
    step(game, 200);
    check(game.camera.targetX === target, 'the camera snapped back from a pan');
    return `at most ${Math.round(worst)} px off centre`;
}, { scheme: { turnTime: 90 } });

const deathHoldsInput = scenario((game, check) => {
    const k = game.getCurrentKoala();
    k.health = 0;
    step(game, 2);
    check(k.isDying, 'the koala should be dying');
    const x = k.x;
    send(game, press('right'));
    step(game, 20);
    send(game, release('right'), press('fire'));
    step(game, 5);
    send(game, release('fire'), press('fire'));
    step(game, 1);
    check(k.isDying && k.x === x, `it walked ${k.x - x} px`);
    check(game.phase === 'aiming' && game.projectiles.length === 0, `it fired (phase ${game.phase})`);
});

const oneRetreat = scenario((game, check) => {
    for (const t of game.teams) for (const k of t.koalas) k.health = 500;
    game.weaponManager.weapons.dynamite.ammo = 1;
    send(game, { t: 'sel', id: 'dynamite' }, press('fire'));
    step(game, 30);
    send(game, release('fire'), press('fire'));
    let retreat = 0;
    const turn = game.turnManager.turnCounter;
    until(game, () => { if (game.phase === 'retreat') retreat++; return game.turnManager.turnCounter !== turn; });
    const secs = retreat * FIXED_DT;
    check(secs > 2.5 && secs < 3.5, `retreated for ${secs.toFixed(1)} s instead of 3`);
    return `${secs.toFixed(1)} s of retreat`;
}, { scheme: { retreatTime: 3 } });

const deadDontRetreat = scenario((game, check) => {
    const k = game.getCurrentKoala();
    const turn = game.turnManager.turnCounter;
    // Point-blank into the ground at the koala's own feet
    k.health = 1;
    send(game, { t: 'pmove', x: k.x, y: k.y + 200 }, press('fire'));
    step(game, 10);
    send(game, release('fire'), press('fire'));
    let retreat = 0;
    until(game, () => {
        if (game.phase === 'retreat' && !k.isAlive) retreat++;
        return game.turnManager.turnCounter !== turn;
    });
    check(!k.isAlive, 'the shot should have been fatal');
    check(retreat <= 1, `${(retreat * FIXED_DT).toFixed(1)} s of retreat for a dead koala`);
});

const teleportWater = scenario((game, check) => {
    const team = game.getCurrentTeam();
    const k = game.getCurrentKoala();
    game.waterLevel = 700;
    let x = 0;
    for (let i = 100; i < 2300 && !x; i += 10) if (game.terrain.getGroundY(i) > 760) x = i;
    const ammo = team.weapons.teleport.ammo;
    const from = k.x;
    send(game, { t: 'sel', id: 'teleport' }, { t: 'pdown', x, y: 800 }, { t: 'pup' });
    check(x > 0, 'no low ground on this map');
    check(team.weapons.teleport.ammo === ammo, 'the teleport was used up');
    check(k.x === from, 'the koala moved');
});

const rematchReplay = async () => {
    const game = await hotseat();
    let replayed;
    try {
        toAiming(game);
        // Leave the first match with an odd fuse and a key held down
        send(game, press('timer1'), press('right'));
        const start = game.start;
        let started;
        game.start = function () { return (started = start.call(this)); };
        game.reset();
        await started;
        const im = game.inputManager;
        const clean = game.weaponManager.timer === DEFAULT_FUSE && !im.held.right;
        toAiming(game);
        const k = game.getCurrentKoala();
        send(game, { t: 'sel', id: 'grenade' }, { t: 'pmove', x: k.x + 100, y: k.y - 150 }, press('fire'));
        step(game, 30);
        send(game, release('fire'), press('fire'), release('fire'));
        const seen = [];
        const watch = (g, frames, list) => {
            for (let i = 0; i < frames; i++) {
                g.update(FIXED_DT);
                if (g.frame > 300 && g.frame % 30 === 0) list.push(fingerprint(g));
            }
        };
        watch(game, 900, seen);
        const replay = game.replayRecorder.build();
        replayed = await createHeadlessGame({
            seed: replay.seed, teamsConfig: replay.teamsConfig, scheme: replay.scheme, replay
        });
        const again = [];
        watch(replayed, game.frame, again);
        const same = seen.length > 10 && seen.length === again.length && seen.every((h, i) => h === again[i]);
        return {
            pass: clean && same,
            detail: !clean ? 'input or fuse carried over into the rematch'
                : same ? `${seen.length} checkpoints identical` : 'the replay played out differently'
        };
    } finally {
        game.destroy();
        replayed?.destroy();
    }
};

const meleeAccuracy = scenario((game, check) => {
    const k = game.getCurrentKoala();
    const enemy = game.teams.find(t => t !== k.team).koalas[0];
    enemy.x = k.x + 22;
    enemy.y = k.y;
    k.aimAngle = 0;
    k.facingLeft = false;
    game.weaponManager.weapons.bat.ammo = 1;
    const before = enemy.health;
    send(game, { t: 'sel', id: 'bat' }, press('fire'));
    step(game, 60);
    const row = game.stats.summary().teams.find(t => t.name === k.team.name);
    check(enemy.health < before, 'the bat missed');
    check(row.shots === 1 && row.hits === 1 && row.accuracy === 100, `${row.shots} shots, ${row.hits} hits, ${row.accuracy}%`);
});

const usableStartWeapon = scenario((game, check) => {
    for (const t of game.teams) {
        for (const id in t.weapons) t.weapons[id].ammo = 0;
        t.weapons.grenade.ammo = 2;
        t.weapons.skip.ammo = Infinity;
    }
    toNextTurn(game);
    const wm = game.weaponManager;
    check(wm.currentWeapon.id === 'grenade', `started with ${wm.currentWeapon.id}`);
    // An empty weapon says so instead of charging a dud
    wm.weapons.grenade.ammo = 0;
    send(game, press('fire'));
    check(game.phase === 'aiming', `an empty weapon went to phase ${game.phase}`);
    send(game, release('fire'));
    // With nothing left at all there is still a way to end the turn
    toNextTurn(game);
    for (const t of game.teams) t.weapons.grenade.ammo = 0;
    toNextTurn(game);
    check(wm.currentWeapon.id === 'skip', `nothing left, holding ${wm.currentWeapon.id}`);
});

const cancelShot = scenario((game, check) => {
    const charge = () => {
        send(game, press('fire'));
        step(game, 20);
        send(game, release('fire'));
    };
    charge();
    check(game.phase === 'armed', `should be armed, is ${game.phase}`);
    send(game, press('cancel'), release('cancel'));
    check(game.phase === 'aiming', `cancel left it ${game.phase}`);
    // Switching weapons calls the shot off as well
    charge();
    send(game, { t: 'sel', id: 'grenade' });
    check(game.phase === 'aiming' && game.weaponManager.currentWeapon.id === 'grenade', 'switching kept the old charge');
    send(game, { t: 'sel', id: 'no-such-weapon' });
    check(game.getCurrentTeam().lastSelectedWeapon === 'grenade', 'an unknown weapon was remembered');
});

const fusePerTeam = scenario((game, check) => {
    const first = game.getCurrentTeam();
    send(game, press('timer1'), release('timer1'));
    toNextTurn(game);
    check(game.weaponManager.timer === DEFAULT_FUSE, `the other team got a ${game.weaponManager.timer} s fuse`);
    toNextTurn(game);
    check(game.getCurrentTeam() === first && game.weaponManager.timer === 1, 'the first team lost its setting');
});

const delayedOrder = scenario((game, check) => {
    const order = [];
    for (let i = 0; i < 4; i++) game.scheduleDelayedAction(50, () => order.push(i));
    game.scheduleDelayedAction(400, () => order.push('late'));
    step(game, 10);
    check(order.join() === '0,1,2,3', `ran as ${order}`);
    step(game, 30);
    check(order.at(-1) === 'late', 'a later action was lost');
});

const interpolation = scenario((game, check) => {
    const k = game.getCurrentKoala();
    const lerp = new RenderInterpolator();
    lerp.capture(game);
    const x0 = k.x, camX0 = game.camera.x;
    k.x += 10;
    game.camera.x += 20;
    lerp.apply(game, 0.5);
    const off = Math.max(Math.abs(k.x - (x0 + 5)), Math.abs(game.camera.x - (camX0 + 10)));
    check(off < 1e-6, `off half-way by ${off}`);
    lerp.restore();
    check(k.x === x0 + 10 && game.camera.x === camX0 + 20, 'not put back');
    lerp.capture(game);
    k.x += 500; // teleported
    lerp.apply(game, 0.5);
    check(k.x === x0 + 510, 'a teleport was smeared across the map');
    lerp.restore();
});

const terrainPicture = scenario((game, check) => {
    const terrain = game.terrain;
    const pixels = (c) => c.getContext('2d').getImageData(0, 0, terrain.width, terrain.height).data;
    /** Largest channel difference over opaque pixels, and any alpha mismatch. */
    const differs = () => {
        const a = pixels(terrain.canvas), b = pixels(terrain.getDisplayCanvas());
        let n = 0;
        for (let i = 3; i < a.length; i += 4) {
            if (Math.abs(a[i] - b[i]) > 2 || (a[i] > 250 && Math.abs(a[i - 1] - b[i - 1]) > 3)) n++;
        }
        return n;
    };
    check(differs() === 0, 'the first copy differs');
    const y = terrain.getGroundY(1200);
    terrain.createCrater(1200, y, 70);
    terrain.createCrater(5, 900, 60);
    terrain.addGirder(1200, y - 150);
    check(terrain.dirtyRects.length === 3, `${terrain.dirtyRects.length} dirty areas`);
    const n = differs();
    check(n === 0, `${n} pixels missed after edits`);
    for (let i = 0; i < 80; i++) terrain.createCrater(400 + i * 5, 1000, 12);
    check(differs() === 0, 'a burst of edits was not copied');
});

const loopSurvives = scenario((game, check) => {
    const realUpdate = game.update;
    const realError = console.error;
    const realRaf = window.requestAnimationFrame;
    let scheduled = 0, reported = 0;
    window.requestAnimationFrame = () => ++scheduled;
    console.error = () => { reported++; };
    try {
        game.lastTime = 1000;
        game.update = () => { throw new Error('boom'); };
        game.gameLoop(1050);
        game.update = realUpdate;
        const frame = game.frame;
        game.gameLoop(1100);
        check(scheduled === 2, `scheduled ${scheduled} frames`);
        check(reported === 1, `reported ${reported} errors`);
        check(game.frame > frame, 'the match did not carry on');
    } finally {
        window.requestAnimationFrame = realRaf;
        console.error = realError;
        game.update = realUpdate;
    }
});

/** Maps on which a koala used to slide off its spawn into the water. */
const steadySpawns = async () => {
    const drowned = [];
    const seeds = [9, 26, 34, 57].map(n => n * 7919);
    for (const seed of seeds) {
        const team = (name, color) => ({ name, color, koalaCount: 3 });
        const game = await createHeadlessGame({
            seed, scheme: defaultScheme(), teamsConfig: [team('A', 'red'), team('B', 'blue')]
        });
        step(game, 1200); // most of the first turn, nobody touching anything
        const dead = game.teams.flatMap(t => t.koalas).filter(k => !k.isAlive).length;
        if (dead) drowned.push(`${dead} on seed ${seed}`);
        game.destroy();
    }
    return {
        pass: drowned.length === 0,
        detail: drowned.length ? 'drowned at the start: ' + drowned.join(', ') : `${seeds.length} maps, nobody slid into the water`
    };
};

/** A custom map that is one shallow strip of ground, like a first doodle. */
const shallowMap = async () => {
    const c = document.createElement('canvas');
    c.width = 2400;
    c.height = 1200;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#654321';
    ctx.fillRect(400, 700, 1600, 50);
    const game = await hotseat({}, { customMap: { name: 'strip', terrain: c.toDataURL(), spawns: null } });
    const koalas = game.teams.flatMap(t => t.koalas);
    step(game, 600);
    const dead = koalas.filter(k => !k.isAlive).length;
    const pass = dead === 0 && koalas.every(k => k.x > 390 && k.x < 2010 && k.y < 700);
    const detail = koalas.map(k => `${Math.round(k.x)},${Math.round(k.y)}`).join(' ');
    game.destroy();
    return { pass, detail: `${dead} drowned; ${detail}` };
};

export const REGRESSION_TESTS = [
    ['A shallow custom map can be played on', shallowMap],
    ['Koalas stay where they spawn', steadySpawns],
    ['Turn starts with the koala centred at any zoom', cameraCentred],
    ['Camera follows a walking koala, leaves a pan alone', cameraFollows],
    ['No walking or firing while a koala self-destructs', deathHoldsInput],
    ['A slow fuse gives one retreat, not two', oneRetreat],
    ['A dead koala gets no retreat', deadDontRetreat],
    ['Teleport refuses ground under risen water', teleportWater],
    ['A rematch starts clean and its replay matches', rematchReplay],
    ['Melee hits count towards accuracy', meleeAccuracy],
    ['Turns start with a weapon that works', usableStartWeapon],
    ['A locked shot can be cancelled or switched away', cancelShot],
    ['Each team keeps its own fuse', fusePerTeam],
    ['Delayed actions run in order', delayedOrder],
    ['Interpolated drawing never moves the simulation', interpolation],
    ['The drawn terrain matches the real one', terrainPicture],
    ['One broken frame does not end the match', loopSurvives]
];
