/**
 * AIController - CPU opponents for single player, in the spirit of
 * Worms Armageddon's CPU teams (CPU 1-5).
 *
 * The AI drives a CPU-flagged team through the exact same Game APIs the
 * human player uses (selectWeapon / aimAngle / fireWeapon / canWalkUp), so
 * everything downstream — physics, damage, retreat, turn handover — behaves
 * identically to a human turn. It never touches the network: CPU teams only
 * exist in local (isPractice) games.
 *
 * Aiming works like WA's: the CPU brute-force simulates real trajectories
 * (same gravity/wind constants as Physics) over an angle × power grid and
 * fires the best solution it finds, with an accuracy jitter that shrinks as
 * the difficulty rises. Difficulty 0 is a special "passive" brain used as
 * living targets in Training mode — it just skips every turn.
 *
 * From CPU 3 up the brain also uses utilities when no shot is on: it
 * blowtorches toward close enemies hidden behind terrain, drills down onto
 * enemies directly below, bridges gaps with girders while walking, and
 * (CPU 4-5) ropes out of pits and teleports out of hopeless positions.
 * Tools that need held input (rope, blowtorch) are driven through the
 * virtual control pad (this.control) that Game.getControl() hands to them.
 */

const GRAVITY = 400;      // matches Physics.gravity
const WIND_ACCEL = 240;   // matches Physics.windAccel (scaled by game.wind)
const SPAWN_OFFSET = 30;  // matches fireWeapon's projectile spawn offset
const LOW_GRAVITY = 0.45; // matches the low-gravity crate buff in Physics
const TOP_CULL = -500;    // matches ProjectileSystem's out-of-bounds top

// Trajectory simulations per simulation frame while the CPU "thinks". The
// search is spread over the thinking pause instead of running in one tick
// (thousands of sims in one frame froze the game). A fixed COUNT, never a
// time budget, so replays and re-runs step it identically.
const SIMS_PER_FRAME = 60;

/**
 * Per-difficulty behaviour profiles (index = difficulty 1..5).
 * angleSteps/powerSteps control search resolution; jitter is the aim error
 * applied to the found solution; acceptErr is how close (px) a predicted
 * impact must land before the CPU stops looking for something better.
 */
const PROFILES = {
    1: {
        thinkTime: 2.2, angleSteps: 12, powerSteps: 4,
        angleJitter: 0.08, powerJitter: 0.10, acceptErr: 120,
        canWalk: false, useAirstrike: false, useTools: false, useRope: false, useTeleport: false,
        weapons: ['bazooka', 'grenade', 'shotgun']
    },
    2: {
        thinkTime: 1.8, angleSteps: 16, powerSteps: 5,
        angleJitter: 0.05, powerJitter: 0.06, acceptErr: 90,
        canWalk: false, useAirstrike: false, useTools: false, useRope: false, useTeleport: false,
        weapons: ['bazooka', 'grenade', 'shotgun', 'handgun', 'mortar']
    },
    3: {
        thinkTime: 1.4, angleSteps: 20, powerSteps: 6,
        angleJitter: 0.025, powerJitter: 0.035, acceptErr: 70,
        canWalk: true, useAirstrike: false, useTools: true, useRope: false, useTeleport: false,
        weapons: ['bazooka', 'grenade', 'shotgun', 'handgun', 'uzi', 'mortar', 'cluster', 'dynamite']
    },
    4: {
        thinkTime: 1.1, angleSteps: 26, powerSteps: 7,
        angleJitter: 0.012, powerJitter: 0.02, acceptErr: 50,
        canWalk: true, useAirstrike: true, useTools: true, useRope: true, useTeleport: true,
        weapons: ['bazooka', 'grenade', 'shotgun', 'handgun', 'uzi', 'mortar', 'cluster',
            'dynamite', 'petrol', 'holygrenade', 'banana', 'minigun']
    },
    5: {
        thinkTime: 0.8, angleSteps: 32, powerSteps: 8,
        angleJitter: 0.005, powerJitter: 0.008, acceptErr: 35,
        canWalk: true, useAirstrike: true, useTools: true, useRope: true, useTeleport: true,
        weapons: ['bazooka', 'grenade', 'shotgun', 'handgun', 'uzi', 'mortar', 'cluster',
            'dynamite', 'petrol', 'holygrenade', 'banana', 'minigun', 'sheep']
    }
};

export class AIController {
    constructor(game) {
        this.game = game;

        // Turn-scoped state machine: idle → thinking → walking? → aiming → done
        this.state = 'idle';
        this.stateTimer = 0;
        this.plan = null;          // { weaponId, angle, power, timer?, target, impact }
        this.lastTurnSeen = -1;
        this.replansLeft = 0;
        this.walkDir = 0;
        this.walkTimer = 0;
        this.walkStuckTime = 0;
        this.aimStartAngle = 0;
        this.aimProgress = 0;

        // Virtual control pad: the CPU's equivalent of the human's held keys
        // and pointer, read by input-driven tools (rope swing, blowtorch) via
        // Game.getControl().
        this.control = {
            held: {},
            simPointer: { x: 0, y: 0, down: false },
            isHeld(action) { return !!this.held[action]; }
        };
    }

    /**
     * CPU dice. Seeded from the match seed (game.aiRandom), so a local
     * match plays out identically when replayed or re-run with the same seed.
     */
    rand() {
        return this.game.aiRandom ? this.game.aiRandom() : Math.random();
    }

    /** Let go of every virtual key/button. */
    releaseControls() {
        this.control.held = {};
        this.control.simPointer.down = false;
    }

    /**
     * Ticked every frame from Game.update. Only acts while the current team
     * is CPU-controlled and the game is in a live turn phase.
     */
    update(dt) {
        const g = this.game;
        if (g.isGameOver || g.isPaused) return;

        const team = g.getCurrentTeam();
        if (!team || !team.isCPU) {
            this.state = 'idle';
            return;
        }

        // New turn for a CPU team → start thinking
        if (g.turnManager.turnCounter !== this.lastTurnSeen && g.phase === 'aiming') {
            this.lastTurnSeen = g.turnManager.turnCounter;
            this.beginTurn(team);
        }

        // Retreat: scoot away from where our shot is landing — but never
        // off a cliff or into the water
        if (g.phase === 'retreat' && this.plan && this.plan.retreatDir) {
            this.releaseControls();
            const k = g.getCurrentKoala();
            if (k && this.safeAhead(k, this.plan.retreatDir)) {
                this.walkKoala(k, this.plan.retreatDir, dt);
            }
            return;
        }

        // Input-driven tools run in their own phases
        if (this.state === 'torching') {
            this.updateTorching(dt);
            return;
        }
        if (this.state === 'roping' || this.state === 'landing') {
            this.updateRoping(dt);
            return;
        }

        if (g.phase !== 'aiming' && g.phase !== 'firing') {
            // Our shot is in flight / resolving. If the phase comes back to
            // aiming in the same turn (shotgun second shell), replan quickly.
            if (this.state !== 'idle' && this.state !== 'awaitPhase') return;
        }

        // Shotgun second shot (or any keeps-turn weapon): phase returned to
        // 'aiming' within the same turn after we already fired.
        if (this.state === 'awaitPhase' && g.phase === 'aiming') {
            this.startThinking(0.6);
            this.plan = null;
        }

        const koala = g.getCurrentKoala();
        if (!koala || !koala.isAlive) return;

        // Panic button: almost out of time and still no shot fired → skip
        if (g.phase === 'aiming' && g.turnTimer < 1.5 &&
            (this.state === 'thinking' || this.state === 'walking')) {
            this.fireSkip();
            return;
        }

        switch (this.state) {
            case 'thinking':
                this.stateTimer -= dt;
                // Work on the decision during the pause, a slice per frame
                if (!this.decideJob) {
                    this.decideJob = this.decideGen(team, koala);
                    this.decideAction = null;
                }
                if (!this.decideAction) {
                    this.simBudget = SIMS_PER_FRAME;
                    const step = this.decideJob.next();
                    if (step.done) this.decideAction = step.value || (() => this.fireSkip());
                }
                // Act once the pause is over AND the search has finished
                if (this.stateTimer <= 0 && this.decideAction) {
                    const act = this.decideAction;
                    this.decideJob = null;
                    this.decideAction = null;
                    act();
                }
                break;

            case 'walking':
                this.updateWalking(koala, dt);
                break;

            case 'aiming':
                this.updateAimingState(koala, dt);
                break;
        }
    }

    beginTurn(team) {
        const profile = this.profileFor(team);
        this.plan = null;
        this.walkDir = 0;
        this.replansLeft = profile.canWalk ? 1 : 0;
        this.releaseControls();
        this.girdersPlaced = 0;
        this.ropeTried = false;
        this.teleportTried = false;
        this.toolTried = false;
        // Humanized thinking pause (passive dummies react almost instantly)
        this.startThinking(team.aiDifficulty === 0
            ? 0.4
            : profile.thinkTime * (0.6 + this.rand() * 0.8));
    }

    /** Enter the thinking state with a fresh (not yet started) decision. */
    startThinking(pause) {
        this.state = 'thinking';
        this.stateTimer = pause;
        this.decideJob = null;
        this.decideAction = null;
    }

    /** Spend one trajectory sim from this frame's budget; true = yield now. */
    spendSim() {
        return --this.simBudget <= 0;
    }

    /** Ground ahead is walkable (no deadly drop, no water). */
    safeAhead(koala, dir) {
        const g = this.game;
        const aheadX = koala.x + dir * 14;
        const groundAhead = g.terrain.getGroundBelow(aheadX, koala.y);
        return !(groundAhead - koala.y > 110 || groundAhead >= g.waterLevel - 5);
    }

    profileFor(team) {
        const d = Math.max(1, Math.min(5, Math.round(team.aiDifficulty || 1)));
        return PROFILES[d];
    }

    // ------------------------------------------------------------------
    // Decision making
    // ------------------------------------------------------------------

    /**
     * Pick a target and a weapon, and compute a firing solution. A generator:
     * the trajectory search yields whenever this frame's sim budget runs
     * out, and the final value is the action to take when thinking ends.
     */
    *decideGen(team, koala) {
        // Passive brain (training dummies): always skip
        if (team.aiDifficulty === 0) return () => this.fireSkip();

        const profile = this.profileFor(team);
        const targets = this.rankTargets(team, koala);
        if (targets.length === 0) return () => this.fireSkip();

        let best = null; // { plan, err }
        for (const target of targets.slice(0, 3)) {
            const plan = yield* this.planForTarget(team, koala, target, profile);
            if (plan && (!best || plan.err < best.err)) {
                best = plan;
            }
            if (best && best.err <= profile.acceptErr) break;
        }

        return () => {
            if (!koala.isAlive) return;
            // Nothing decent found: dig toward them, walk closer, rope out of
            // a pit or teleport away — else fire the least-bad ballistic
            // solution anyway (a wild bazooka beats sulking).
            if (!best || best.err > profile.acceptErr * 2.5) {
                if (this.tryUtility(team, koala, targets[0], profile, best)) return;
            }
            if (!best) {
                this.fireSkip();
                return;
            }
            this.executePlan(koala, best);
        };
    }

    // ------------------------------------------------------------------
    // Utilities (CPU 3+)
    // ------------------------------------------------------------------

    /**
     * Try a non-shooting move when no decent shot exists. Returns true if
     * the CPU committed to something (and the turn continues from there).
     */
    tryUtility(team, koala, target, profile, best) {
        const g = this.game;
        const noMovement = !!g.scheme?.artilleryMode;
        const dx = target.x - koala.x;
        const dy = target.y - koala.y;

        if (profile.useTools && !this.toolTried && !noMovement) {
            // Target directly below, terrain in between: drill down on them
            if (Math.abs(dx) < 40 && dy > 60 && this.canUse(team, 'drill') &&
                !this.lineOfSightClear(team, koala, target)) {
                this.toolTried = true;
                this.useInstantTool(koala, 'drill');
                return true;
            }
            // Close but walled off: torch a tunnel toward them
            if (Math.abs(dx) < 260 && Math.abs(dy) < 90 && this.canUse(team, 'blowtorch') &&
                !this.lineOfSightClear(team, koala, target)) {
                this.toolTried = true;
                this.startTorching(koala, target);
                return true;
            }
        }

        if (profile.canWalk && this.replansLeft > 0 && !noMovement && !this.isTrapped(koala)) {
            this.replansLeft--;
            this.startWalking(koala, target);
            return true;
        }

        if (profile.useRope && !this.ropeTried && !noMovement && this.isTrapped(koala) &&
            this.canUse(team, 'rope')) {
            this.ropeTried = true;
            if (this.startRoping(koala, target)) return true;
        }

        if (profile.useTeleport && !this.teleportTried && this.canUse(team, 'teleport') &&
            (!best || best.err > profile.acceptErr * 4)) {
            this.teleportTried = true;
            const spot = this.pickTeleportSpot(team, koala);
            if (spot) {
                this.executePlan(koala, {
                    weaponId: 'teleport', targetted: true,
                    targetX: spot.x, targetY: spot.y, angle: koala.aimAngle, power: 1, err: 0
                });
                return true;
            }
        }
        return false;
    }

    /** Neither direction walkable: boxed into a pit or a tunnel. */
    isTrapped(koala) {
        const physics = this.game.physics;
        return !physics.canWalkUp(koala, 3).canMove && !physics.canWalkUp(koala, -3).canMove;
    }

    /** Fire a tool that needs no further input (drill). */
    useInstantTool(koala, weaponId) {
        const g = this.game;
        g.weaponManager.selectWeapon(weaponId);
        g.updateWeaponUI();
        this.plan = { weaponId, retreatDir: 0 };
        this.state = 'awaitPhase';
        g.fireWeapon(koala.aimAngle, 1);
    }

    startTorching(koala, target) {
        const g = this.game;
        g.weaponManager.selectWeapon('blowtorch');
        g.updateWeaponUI();
        this.plan = { weaponId: 'blowtorch', target, retreatDir: target.x > koala.x ? -1 : 1 };
        this.torchTarget = target;
        this.state = 'torching';
        g.fireWeapon(koala.aimAngle, 1);
    }

    /** Hold the torch on the target until we're through (or out of fuel). */
    updateTorching() {
        const g = this.game;
        const koala = g.getCurrentKoala();
        const pointer = this.control.simPointer;
        if (g.phase !== 'blowtorch' || !koala) {
            this.releaseControls();
            this.state = 'awaitPhase';
            return;
        }
        const t = this.torchTarget;
        pointer.x = t.x;
        pointer.y = t.y - 6;
        pointer.down = true;
        koala.facingLeft = t.x < koala.x;

        // Close enough to have broken through: stop and save the fuel
        if (Math.hypot(t.x - koala.x, t.y - koala.y) < 48 || g.turnTimer < 1) {
            this.releaseControls();
            this.state = 'awaitPhase';
            g.endBlowtorch();
        }
    }

    /**
     * Fire the rope at the highest anchor reachable on the target's side.
     * Returns false if there's nothing to hook.
     */
    startRoping(koala, target) {
        const g = this.game;
        const dir = target.x >= koala.x ? 1 : -1;
        const handY = koala.y - 8;
        const maxLen = g.weaponManager.weapons.rope?.maxLength || 420;

        let angle = null;
        for (let k = 0; k <= 8 && angle === null; k++) {
            const a = -Math.PI / 2 + dir * k * 0.14;
            for (let d = 20; d < maxLen; d += 6) {
                if (g.terrain.checkCollision(koala.x + Math.cos(a) * d, handY + Math.sin(a) * d)) {
                    if (d > 70) angle = a;
                    break;
                }
            }
        }
        if (angle === null) return false;

        koala.aimAngle = angle;
        g.weaponManager.selectWeapon('rope');
        g.updateWeaponUI();
        this.ropeDir = dir;
        this.ropeTime = 0;
        this.state = 'roping';
        g.fireWeapon(angle, 1);
        return true;
    }

    /** Climb, pump toward the target, let go on the upswing, then land. */
    updateRoping(dt) {
        const g = this.game;
        const koala = g.getCurrentKoala();
        const held = this.control.held;
        this.ropeTime += dt;

        if (this.state === 'landing') {
            if (!koala || koala.onGround || this.ropeTime > 3 || !koala.isAlive) {
                this.releaseControls();
                this.startThinking(0.3);
                this.plan = null;
            }
            return;
        }

        // Hook missed (rope gone, back to aiming): think again
        if (!g.ropeState) {
            this.releaseControls();
            if (g.phase === 'aiming') this.startThinking(0.3);
            else this.state = 'awaitPhase';
            return;
        }
        if (g.ropeState.mode !== 'attached') return; // hook still flying

        held.aimUp = this.ropeTime < 0.7;
        held.left = this.ropeTime >= 0.5 && this.ropeDir < 0;
        held.right = this.ropeTime >= 0.5 && this.ropeDir > 0;

        const swingingOut = koala.vx * this.ropeDir > 140 && koala.vy < 0;
        if ((this.ropeTime > 1.3 && swingingOut) || this.ropeTime > 2.6 || g.turnTimer < 3) {
            this.releaseControls();
            g.releaseRope();
            this.state = 'landing';
            this.ropeTime = 0;
        }
    }

    /**
     * A standing spot a sensible distance from the enemy, preferably high
     * ground, away from the water and out of point-blank range.
     */
    pickTeleportSpot(team, koala) {
        const g = this.game;
        const spots = g.validSpawnPoints || [];
        if (spots.length === 0) return null;

        const enemies = [];
        for (const t of g.teams) {
            if (t.alliance === team.alliance) continue;
            for (const k of t.koalas) if (k.isAlive) enemies.push(k);
        }
        if (enemies.length === 0) return null;

        let best = null;
        for (let i = 0; i < 80; i++) {
            const p = spots[Math.floor(this.rand() * spots.length)];
            if (p.y > g.waterLevel - 90) continue;
            // Cheap distance filter first; the column scan only for survivors
            let nearest = Infinity;
            for (const e of enemies) nearest = Math.min(nearest, Math.hypot(e.x - p.x, e.y - p.y));
            if (nearest < 220 || nearest > 750) continue;
            if (!g.terrain.isValidTeleportTarget(p.x, g.waterLevel).valid) continue;
            const score = -p.y * 0.5 - Math.abs(nearest - 450) * 0.3 + this.rand() * 40;
            if (!best || score > best.score) best = { x: p.x, y: p.y, score };
        }
        return best;
    }

    /**
     * All living enemy koalas, best target first. Prefers wounded and nearby
     * enemies, with a bit of randomness so the CPU doesn't tunnel-vision.
     */
    rankTargets(team, koala) {
        const out = [];
        for (const t of this.game.teams) {
            if (t.alliance === team.alliance) continue;
            for (const k of t.koalas) {
                if (!k.isAlive) continue;
                const dist = Math.hypot(k.x - koala.x, k.y - koala.y);
                const score = dist * 0.5 + k.health * 2 + this.rand() * 60;
                out.push({ koala: k, dist, score });
            }
        }
        out.sort((a, b) => a.score - b.score);
        return out.map(o => o.koala);
    }

    /**
     * Best available plan against one target, trying (in order): melee,
     * airstrike, direct-fire guns, then the ballistic search.
     * Returns { weaponId, angle, power, timer, err, target, ... } or null.
     */
    *planForTarget(team, koala, target, profile) {
        const g = this.game;
        const dx = target.x - koala.x;
        const dy = target.y - koala.y;
        const dist = Math.hypot(dx, dy);
        const angleTo = Math.atan2(dy - 10, dx);

        // ---- Melee: right next to them → whack ----
        if (Math.abs(dx) < 46 && Math.abs(dy) < 45) {
            const meleeId = ['bat', 'firepunch', 'dragonball', 'prod']
                .find(id => this.canUse(team, id));
            if (meleeId) {
                return {
                    weaponId: meleeId, angle: angleTo, power: 1,
                    err: 0, target, retreatDir: dx > 0 ? -1 : 1
                };
            }
        }

        // ---- Airstrike: open sky above the target ----
        if (profile.useAirstrike && this.rand() < 0.35 &&
            this.canUse(team, 'airstrike') && this.skyIsClear(target.x, target.y) &&
            Math.abs(dx) > 150) {
            return {
                weaponId: 'airstrike', targetted: true,
                targetX: target.x, targetY: target.y,
                angle: angleTo, power: 1, err: 0, target
            };
        }

        // ---- Guns: clear line of sight ----
        const gunOrder = dist <= 190 ? ['shotgun', 'uzi', 'handgun', 'minigun']
            : ['handgun', 'uzi', 'minigun'];
        for (const gunId of gunOrder) {
            if (!profile.weapons.includes(gunId) || !this.canUse(team, gunId)) continue;
            const gun = team.weapons[gunId];
            if (dist > (gun.maxRange || 200) * 0.95) continue;
            if (!this.lineOfSightClear(team, koala, target)) break;
            return {
                weaponId: gunId, angle: angleTo, power: 1,
                err: 0, target,
                jitterAngle: profile.angleJitter * 0.6
            };
        }

        // ---- Dynamite: point-blank and nothing to swing ----
        if (Math.abs(dx) < 60 && Math.abs(dy) < 40 && profile.weapons.includes('dynamite') &&
            this.canUse(team, 'dynamite')) {
            return {
                weaponId: 'dynamite', angle: dx > 0 ? 0 : Math.PI, power: 0.2,
                err: 15, target, retreatDir: dx > 0 ? -1 : 1
            };
        }

        // ---- Sheep: same level, a walk away, nothing in between ----
        if (Math.abs(dy) < 70 && dist > 90 && dist < 600 && profile.weapons.includes('sheep') &&
            this.canUse(team, 'sheep') && this.lineOfSightClear(team, koala, target)) {
            const dir = dx > 0 ? 1 : -1;
            return {
                weaponId: 'sheep', angle: dir > 0 ? -0.35 : Math.PI + 0.35, power: 0.6,
                err: 30, target, retreatDir: -dir
            };
        }

        // ---- Ballistic search (bazooka / grenade / mortar / cluster ...) ----
        return yield* this.ballisticPlan(team, koala, target, profile);
    }

    /**
     * Grid-search angle × power over the CPU's ballistic arsenal, simulating
     * true trajectories (gravity + wind + terrain). Returns the best plan.
     */
    *ballisticPlan(team, koala, target, profile) {
        // Candidate launchers, in rough preference order
        const timedIds = ['grenade', 'cluster', 'banana', 'holygrenade'];
        const contactIds = ['bazooka', 'mortar', 'petrol'];
        const candidates = [];
        for (const id of contactIds) {
            if (profile.weapons.includes(id) && this.canUse(team, id)) {
                candidates.push({ id, timed: false });
            }
        }
        for (const id of timedIds) {
            if (profile.weapons.includes(id) && this.canUse(team, id)) {
                candidates.push({ id, timed: true });
            }
        }
        if (candidates.length === 0) return null;

        // Big-bomb bias: prefer heavy ordnance on clustered/wounded targets
        // occasionally, otherwise lead with the first (bazooka).
        if (candidates.length > 1 && this.rand() < 0.35) {
            candidates.push(candidates.shift());
        }

        let best = null;
        for (const cand of candidates.slice(0, 2)) {
            const weapon = team.weapons[cand.id];
            // Holy Hand Grenade has no fuse: it goes off once it settles
            const timers = (cand.timed && !weapon.explodesOnSettle)
                ? (profile.angleSteps >= 20 ? [2, 3, 4] : [3])
                : [null];

            for (const timer of timers) {
                const sol = yield* this.searchSolution(koala, target, weapon, timer, profile);
                if (sol && (!best || sol.err < best.err)) {
                    best = {
                        weaponId: cand.id,
                        angle: sol.angle,
                        power: sol.power,
                        timer,
                        err: sol.err,
                        impact: sol.impact,
                        target,
                        jitterAngle: profile.angleJitter,
                        jitterPower: profile.powerJitter,
                        retreatDir: (target.x > koala.x) ? -1 : 1
                    };
                }
            }
            if (best && best.err <= profile.acceptErr) break;
        }
        return best;
    }

    /**
     * Angle × power grid search for one weapon. Scores each shot by the
     * distance from its predicted impact to the target, with a heavy penalty
     * for shots that land on the shooter or an ally.
     */
    *searchSolution(koala, target, weapon, timer, profile) {
        const dir = target.x >= koala.x ? 1 : -1;
        // Koalas a contact shot would stop on (anyone but the shooter)
        const blockers = this._blockers || (this._blockers = []);
        blockers.length = 0;
        for (const t of this.game.teams) {
            for (const k of t.koalas) if (k.isAlive && k !== koala) blockers.push(k);
        }
        const minElev = -1.45; // steep lob
        const maxElev = 0.9;   // shooting downhill
        const powers = [];
        for (let i = 0; i < profile.powerSteps; i++) {
            powers.push(0.35 + (0.65 * i) / Math.max(1, profile.powerSteps - 1));
        }

        let best = null;
        for (let a = 0; a < profile.angleSteps; a++) {
            const elev = minElev + ((maxElev - minElev) * a) / (profile.angleSteps - 1);
            const angle = dir > 0 ? elev : Math.PI - elev;

            for (const power of powers) {
                const impact = this.simulateShot(koala, weapon, angle, power, timer, blockers);
                if (this.spendSim()) yield;
                if (!impact) continue;

                let err = Math.hypot(impact.x - target.x, impact.y - target.y);
                err += this.friendlyFirePenalty(koala, weapon, impact);
                if (impact.water) err += 400;

                if (!best || err < best.err) {
                    best = { angle, power, err, impact };
                }
            }
        }
        return best;
    }

    /**
     * Simulate one shot with the real physics constants. Returns the
     * predicted explosion point { x, y, water? } or null if it left the map.
     * Timed weapons bounce (approximated) until the fuse pops; contact
     * weapons explode on the first terrain/koala hit.
     */
    simulateShot(koala, weapon, angle, power, timer, blockers = null) {
        const g = this.game;
        const speed = (weapon.speed || 0) * Math.max(0.2, power);
        // Same muzzle point the real shot uses
        const muzzle = g.muzzlePoint
            ? g.muzzlePoint(koala, angle, SPAWN_OFFSET)
            : { x: koala.x + Math.cos(angle) * SPAWN_OFFSET, y: (koala.y - 10) + Math.sin(angle) * SPAWN_OFFSET };
        let x = muzzle.x;
        let y = muzzle.y;
        let vx = Math.cos(angle) * speed;
        let vy = Math.sin(angle) * speed;

        // Low-gravity crate buff floats our own shots too
        const lowGrav = g.getCurrentTeam?.()?.buffs?.lowGravity ? LOW_GRAVITY : 1;
        const grav = GRAVITY * (weapon.gravity ?? 1) * lowGrav;
        const windA = weapon.affectedByWind !== false ? g.wind * WIND_ACCEL : 0;
        const bounciness = weapon.bounciness || 0.5;
        // Bouncers: fused grenades, and the Holy Hand Grenade (settles, then blows)
        const timed = timer != null || !!weapon.explodesOnSettle;
        const fuse = timer != null ? timer : (timed ? 8 : Infinity);
        // Contact shots stop on the first koala in the way (friendly fire
        // included — the penalty below then scores it)
        const stopsOnKoalas = !weapon.noContactExplosion && blockers && blockers.length > 0;

        const dt = 1 / 60;
        const maxT = timed ? fuse : 8;
        let t = 0;

        while (t < maxT + dt) {
            const px = x, py = y;
            vy += grav * dt;
            vx += windA * dt;
            x += vx * dt;
            y += vy * dt;
            t += dt;

            if (x < -50 || x > g.worldWidth + 50 || y < TOP_CULL) return null;
            if (y >= g.waterLevel) return { x, y: g.waterLevel, water: true };

            if (stopsOnKoalas) {
                for (let i = 0; i < blockers.length; i++) {
                    const k = blockers[i];
                    const ddx = x - k.x, ddy = y - k.y;
                    if (ddx * ddx + ddy * ddy < 400) return { x, y, koala: k };
                }
            }

            if (g.terrain.checkCollision(x, y)) {
                if (!timed) return { x, y }; // contact weapon: boom

                // Timed weapon: approximate the bounce. Decide the surface
                // orientation by probing which axis the previous position
                // was clear on, then reflect with damping.
                const hitVertical = g.terrain.checkCollision(px, y);   // floor/ceiling
                const hitHorizontal = g.terrain.checkCollision(x, py); // wall
                x = px;
                y = py;
                if (hitHorizontal && !hitVertical) {
                    vx = -vx * bounciness;
                    vy *= 0.9;
                } else {
                    vy = -vy * bounciness;
                    vx *= bounciness * 0.9;
                }
                // Nearly at rest: sit still until the fuse pops
                if (Math.hypot(vx, vy) < 30) {
                    return { x, y };
                }
            }
        }
        return { x, y };
    }

    /**
     * Penalty added to a solution whose blast would catch the shooter or an
     * ally. WA CPUs famously still nuke themselves occasionally — the lower
     * difficulties keep a bit of that charm via their aim jitter instead.
     */
    friendlyFirePenalty(shooter, weapon, impact) {
        const radius = (weapon.explosionRadius || 50) + 25;
        let penalty = 0;
        for (const team of this.game.teams) {
            if (team.alliance !== shooter.team.alliance) continue;
            for (const k of team.koalas) {
                if (!k.isAlive) continue;
                const d = Math.hypot(k.x - impact.x, k.y - impact.y);
                if (d < radius) {
                    penalty += (k === shooter ? 1200 : 800) * (1 - d / radius);
                }
            }
        }
        return penalty;
    }

    /**
     * Straight-line check from the koala's gun to the target: blocked by
     * terrain or by an ally standing in the corridor.
     */
    lineOfSightClear(team, koala, target) {
        const g = this.game;
        const x0 = koala.x, y0 = koala.y - 10;
        const dx = target.x - x0, dy = (target.y - 5) - y0;
        const dist = Math.hypot(dx, dy);
        const lenSq = dx * dx + dy * dy || 1;

        // An ally in the firing corridor (but not the target itself): one
        // point-to-segment test per ally instead of one per ray step
        for (const t of g.teams) {
            if (t.alliance !== team.alliance) continue;
            for (const k of t.koalas) {
                if (!k.isAlive || k === koala || k === target) continue;
                const u = Math.max(0, Math.min(1, ((k.x - x0) * dx + (k.y - y0) * dy) / lenSq));
                const cx = x0 + dx * u, cy = y0 + dy * u;
                if (Math.abs(k.x - cx) < 16 && Math.abs(k.y - cy) < 22) return false;
            }
        }

        const steps = Math.ceil(dist / 6);
        for (let i = 1; i < steps; i++) {
            if (g.terrain.checkCollision(x0 + (dx * i) / steps, y0 + (dy * i) / steps)) return false;
        }
        return true;
    }

    /**
     * True when nothing solid hangs over the target (airstrike can reach it).
     */
    skyIsClear(tx, ty) {
        for (let y = ty - 40; y > 5; y -= 12) {
            if (this.game.terrain.checkCollision(tx, y)) return false;
        }
        return true;
    }

    canUse(team, weaponId) {
        const w = team.weapons?.[weaponId];
        return !!w && w.ammo > 0 && this.game.isWeaponAvailable(w);
    }

    // ------------------------------------------------------------------
    // Execution
    // ------------------------------------------------------------------

    /**
     * Commit to a plan: select the weapon, then swing the aim toward the
     * solution over a short animation before firing.
     */
    executePlan(koala, plan) {
        const g = this.game;

        // Apply the difficulty's aim error now, so what you see the CPU aim
        // at is what actually gets fired.
        if (plan.jitterAngle) {
            plan.angle += this.gauss() * plan.jitterAngle;
        }
        if (plan.jitterPower) {
            plan.power = Math.max(0.2, Math.min(1, plan.power * (1 + this.gauss() * plan.jitterPower)));
        }

        this.plan = plan;
        g.weaponManager.selectWeapon(plan.weaponId);
        const team = g.getCurrentTeam();
        if (team) team.lastSelectedWeapon = plan.weaponId;
        if (plan.timer != null) g.weaponManager.setTimer(plan.timer);
        g.updateWeaponUI();

        koala.facingLeft = Math.cos(plan.angle) < 0;

        this.aimStartAngle = koala.aimAngle;
        this.aimProgress = 0;
        this.state = 'aiming';
    }

    /**
     * Ease the crosshair from the current angle to the planned one, hold a
     * beat, then fire. Targetted weapons (airstrike) skip the aim swing.
     */
    updateAimingState(koala, dt) {
        const g = this.game;
        const plan = this.plan;
        if (!plan) { this.state = 'idle'; return; }

        if (plan.targetted) {
            const weapon = g.weaponManager.currentWeapon;
            this.state = 'awaitPhase';
            g.fireTargettedWeapon(weapon, plan.targetX, plan.targetY);
            return;
        }

        this.aimProgress = Math.min(1, this.aimProgress + dt / 0.7);
        // Shortest-path interpolation between angles
        let delta = plan.angle - this.aimStartAngle;
        while (delta > Math.PI) delta -= 2 * Math.PI;
        while (delta < -Math.PI) delta += 2 * Math.PI;
        const eased = 1 - Math.pow(1 - this.aimProgress, 3);
        koala.aimAngle = this.aimStartAngle + delta * eased;

        if (this.aimProgress >= 1) {
            koala.aimAngle = plan.angle;
            this.state = 'awaitPhase';
            g.fireWeapon(plan.angle, plan.power);
        }
    }

    fireSkip() {
        const g = this.game;
        g.weaponManager.selectWeapon('skip');
        g.updateWeaponUI();
        this.state = 'awaitPhase';
        g.fireWeapon(0, 1);
    }

    // ------------------------------------------------------------------
    // Walking
    // ------------------------------------------------------------------

    startWalking(koala, target) {
        this.walkDir = target.x > koala.x ? 1 : -1;
        this.walkTimer = 1.2 + this.rand() * 1.3;
        this.walkStuckTime = 0;
        this.state = 'walking';
        koala.facingLeft = this.walkDir < 0;
    }

    updateWalking(koala, dt) {
        this.walkTimer -= dt;

        // Don't step off a deadly drop before the cliff check below sees it
        const moved = this.safeAhead(koala, this.walkDir) && this.walkKoala(koala, this.walkDir, dt);
        if (!moved) {
            this.walkStuckTime += dt;
        } else {
            this.walkStuckTime = 0;
        }

        // Stop at cliffs: don't step onto a drop that would hurt
        const g = this.game;
        const aheadX = koala.x + this.walkDir * 14;
        const groundAhead = g.terrain.getGroundBelow(aheadX, koala.y);
        const dropAhead = groundAhead - koala.y;
        const cliff = dropAhead > 110 || groundAhead >= g.waterLevel;

        // CPU 3+: bridge the gap with a girder and keep walking
        if (cliff && koala.onGround && this.bridgeGap(koala)) {
            this.walkTimer = Math.max(this.walkTimer, 0.9);
            return;
        }

        if (this.walkTimer <= 0 || this.walkStuckTime > 0.4 || cliff) {
            this.startThinking(0.35);
        }
    }

    /**
     * Lay a girder level with our feet across the drop ahead (placing one
     * doesn't end the turn). Returns true if a girder went down.
     */
    bridgeGap(koala) {
        const g = this.game;
        const team = g.getCurrentTeam();
        const profile = this.profileFor(team);
        if (!profile.useTools || this.girdersPlaced >= 2 || !this.canUse(team, 'girder')) return false;

        const weapon = team.weapons.girder;
        const x = koala.x + this.walkDir * 62;
        const y = koala.y + koala.height / 2 + 6; // top flange flush with our feet
        g.weaponManager.selectWeapon('girder');
        if (!g.fireTargettedWeapon(weapon, x, y)) return false; // refused (koala in the way)
        this.girdersPlaced++;
        return true;
    }

    /**
     * Ground walk one step, using the same terrain-following move the
     * player's input path uses. Returns true if the koala actually moved.
     */
    walkKoala(koala, dir, dt) {
        const g = this.game;
        if (!koala || !koala.isAlive || dir === 0) return false;
        if (g.scheme?.artilleryMode) return false;
        if (!koala.onGround || koala.isSliding) return false;

        koala.facingLeft = dir < 0;
        const step = dir * 45 * dt; // InputManager.moveSpeed
        const result = g.physics.canWalkUp(koala, step);
        if (result.canMove) {
            koala.x += step;
            if (result.newY !== koala.y) koala.y = result.newY;
            return true;
        }
        return false;
    }

    /** Cheap normal-ish random in roughly [-1.5, 1.5] */
    gauss() {
        return (this.rand() + this.rand() + this.rand()) - 1.5;
    }
}
