import { EventEmitter } from '../utils/EventEmitter.js';
import { globalAudioManager } from './AudioManager.js';
import { log } from '../utils/Logger.js';
import { DEFAULT_FUSE } from './GameConstants.js';

export class TurnManager extends EventEmitter {
    constructor(game) {
        super();
        this.game = game;

        this.currentTeamIndex = 0;
        this.currentKoalaIndex = 0;

        this.defaultTurnTime = 30;
        this.turnTime = this.defaultTurnTime;
        this.turnTimer = this.turnTime;

        this.phase = 'waiting'; // waiting, aiming, firing, projectile, retreat, damage, nextTurn
        this.countdownTimer = 0;

        this.retreatTime = 5;
        this.retreatTimer = 0;

        // Grace period after firing
        this.projectileGraceTimer = 0;

        // The retreat already ran this turn (a slow fuse outlasted it), so
        // the turn ends once that has gone off instead of retreating again
        this.retreatUsed = false;

        // Sudden death: once enough game time has elapsed AND every team has had
        // an equal number of turns (a full round just completed), the gloves come
        // off. elapsedGameTime is advanced in fixed steps from Game.update() and
        // the trigger is evaluated in startTurn().
        this.suddenDeathTime = 1800;       // seconds of active play before it can start
        this.suddenDeathHealthCap = 25;    // initial HP cap applied on activation
        this.suddenDeathDecay = 5;         // HP every surviving koala loses each turn
        this.waterRisePerTurn = 12;        // px the water surface climbs each turn
        this.suddenDeathActive = false;
        this.elapsedGameTime = 0;
        this.roundNumber = 1;
        this.lastTeamIndex = -1;

        // Turns started so far. Guards delayed callbacks against firing into
        // a later turn, and numbers the per-turn checksums online.
        this.turnCounter = 0;
    }

    reset() {
        this.currentTeamIndex = 0;
        this.currentKoalaIndex = 0;
        this.turnTime = this.defaultTurnTime;
        this.turnTimer = this.turnTime;
        this.phase = 'waiting';
        this.countdownTimer = 0;
        this.retreatTimer = 0;
        this.projectileGraceTimer = 0;
        this.retreatUsed = false;
        this.suddenDeathActive = false;
        this.elapsedGameTime = 0;
        this.roundNumber = 1;
        this.lastTeamIndex = -1;
        this.turnCounter = 0;
        this.damageProcessed = false;
    }

    /** Write the turn clock only when the shown whole second changes. */
    setTimerText(el, seconds) {
        const secs = Math.ceil(seconds);
        if (el._shownSecs === secs) return;
        el._shownSecs = secs;
        el.textContent = secs;
    }

    /**
     * The weapon a team starts its turn holding: its last used one, else the
     * bazooka, else the first weapon it can actually fire. A scheme or
     * mission may hand out no bazookas at all, and starting on an empty
     * weapon leaves the player charging shots that never go off.
     */
    pickStartingWeapon(team) {
        const usable = (w) => !!w && w.ammo > 0 && this.game.isWeaponAvailable(w);
        for (const id of [team.lastSelectedWeapon, 'bazooka']) {
            if (id && usable(team.weapons[id])) return id;
        }
        let tool = null;
        for (const id in team.weapons) {
            const weapon = team.weapons[id];
            if (!usable(weapon)) continue;
            if (!weapon.utility) return id;
            if (!tool && weapon.type !== 'surrender') tool = id;
        }
        return tool || 'bazooka';
    }

    startTurn() {
        this.phase = 'aiming';
        this.retreatUsed = false;
        this.turnCounter++;
        this.damageProcessed = false;
        this.game.stats?.onTurnStart();

        // Online, the controls change hands here: whatever the previous
        // player was still holding must not carry into this player's turn
        if (this.game.net) this.game.inputManager.resetSimInput();

        // Advance the round counter and trigger sudden death if it's time.
        // Done before turnTimer is set so a freshly-activated sudden death can
        // shorten this very turn.
        this.trackRoundProgress();

        this.turnTimer = this.turnTime;
        this.game.randomizeWind();
        this.game.shotgunShotsRemaining = 0; // Reset multi-shot counter
        this.game.homingTarget = null;       // Clear last turn's homing target marker

        // Update timer display
        const timerEl = this.game.dom.elements.turnTimer;
        if (timerEl) {
            this.setTimerText(timerEl, this.turnTimer);
            timerEl.classList.remove('low-time', 'retreat-mode');
        }

        // Keep the soundtrack matched to the current game mode. This is the
        // single source of truth for in-game music: battle normally, sudden
        // death once it kicks in.
        const desiredTheme = this.suddenDeathActive ? 'suddenDeath' : 'battle';
        if (globalAudioManager.currentTheme !== desiredTheme) {
            globalAudioManager.playTheme(desiredTheme);
        }
        // Barks this turn use the active team's voice pack
        this.game.audioManager.voicePack = this.game.teams[this.currentTeamIndex]?.style?.voice;
        this.game.audioManager.playTurnStart();

        // Stow any parachutes left deployed from the previous turn
        for (const t of this.game.teams) {
            for (const k of t.koalas) {
                k.parachuteActive = false;
                k.parachuteDeployed = false;
            }
        }

        // Switch to current team's inventory
        const team = this.game.teams[this.currentTeamIndex];
        if (team && team.weapons) {
            // Swap inventory
            this.game.weaponManager.weapons = team.weapons;

            this.game.weaponManager.selectWeapon(this.pickStartingWeapon(team));
            // Each team keeps its own grenade fuse setting
            this.game.weaponManager.timer = team.fuse ?? DEFAULT_FUSE;
        }

        // Find next alive koala
        this.selectNextKoala();

        const koala = this.game.getCurrentKoala();
        if (koala) {
            this.game.centerCameraOnTurn(koala);

            // Update UI
            this.game.updateTurnIndicator();
            this.game.updateWeaponUI();
        }

        // Check for loot crate spawn
        this.game.lootManager.onTurnStart();

        // Online: every client fingerprints its world at the start of each
        // turn and compares it with the host's (LockstepSession)
        this.game.net?.onTurnStart(this.turnCounter);
    }

    /**
     * Advance the round counter and flip on sudden death once enough rounds
     * have been played. Called from startTurn() with currentTeamIndex already
     * set to the team whose turn is starting.
     */
    trackRoundProgress() {
        // A round completes whenever play wraps back to an earlier team slot
        // (e.g. last team -> first team). Dead teams are skipped, but the index
        // only ever decreases on a wrap, so this still holds. When it happens,
        // every team has had the same number of turns this round.
        const roundCompleted = this.currentTeamIndex <= this.lastTeamIndex;
        if (roundCompleted) {
            this.roundNumber++;
        }
        this.lastTeamIndex = this.currentTeamIndex;

        // Start sudden death only at a round boundary (so everyone has had equal
        // turns) once the predetermined amount of game time has elapsed.
        if (!this.suddenDeathActive && roundCompleted &&
            this.elapsedGameTime >= this.suddenDeathTime) {
            this.activateSuddenDeath();
        }
    }

    /**
     * Kick off sudden death: shorter turns, every survivor knocked down to the
     * health cap, music switch (handled by startTurn) and an on-screen banner.
     */
    activateSuddenDeath() {
        this.suddenDeathActive = true;
        log.debug(`💀 SUDDEN DEATH! (round ${this.roundNumber}, ${Math.floor(this.elapsedGameTime)}s elapsed)`);

        // Turns get shorter from here on — no more stalling.
        this.turnTime = Math.min(this.turnTime, 20);

        // Knock every surviving koala down to the sudden-death cap
        for (const team of this.game.teams) {
            for (const koala of team.koalas) {
                if (koala.isAlive && koala.health > this.suddenDeathHealthCap) {
                    koala.health = this.suddenDeathHealthCap;
                }
            }
        }
        this.game.updateTeamHealth();

        this.game.announceSuddenDeath();
    }

    /**
     * Ongoing sudden-death pressure, applied once per turn from processDamage():
     * the water creeps up the map and every surviving koala takes poison damage.
     * Any deaths that result are handled by the normal death sweep that follows
     * in processDamage(), and drowning from the risen water is caught during the
     * settle wait — so this only needs to mutate health and the water level.
     */
    applySuddenDeathEscalation() {
        // Water surface climbs (smaller Y = higher water), down to a floor so a
        // long stalemate never swallows the entire map.
        const waterFloor = this.game.worldHeight * 0.4;
        this.game.waterLevel = Math.max(waterFloor, this.game.waterLevel - this.waterRisePerTurn);

        // Poison: drain a little health from everyone still standing.
        for (const team of this.game.teams) {
            for (const koala of team.koalas) {
                if (koala.isAlive) {
                    koala.health = Math.max(0, koala.health - this.suddenDeathDecay);
                    this.game.createFloatingText(koala.x, koala.y - 40, `-${this.suddenDeathDecay}`, '#9be36b');
                }
            }
        }
        this.game.updateTeamHealth();
    }

    selectNextKoala() {
        const team = this.game.teams[this.currentTeamIndex];

        if (!team || !team.isAlive()) {
            console.warn('selectNextKoala: Team is dead, should have been skipped');
            return;
        }

        let found = false;
        for (let i = 0; i < team.koalas.length; i++) {
            const idx = (team.currentKoalaIndex + i) % team.koalas.length;
            if (team.koalas[idx].isAlive) {
                this.currentKoalaIndex = idx;
                team.currentKoalaIndex = idx;
                found = true;
                log.debug(`🐨 Selected ${team.name} koala ${idx}: ${team.koalas[idx].name}`);
                break;
            }
        }

        if (!found) {
            console.error('selectNextKoala: No alive koala found but team.isAlive() was true!');
        }
    }

    nextTeam() {
        const prevTeam = this.currentTeamIndex;

        const finishedTeam = this.game.teams[this.currentTeamIndex];
        if (finishedTeam) {
            finishedTeam.currentKoalaIndex = (this.currentKoalaIndex + 1) % finishedTeam.koalas.length;

            // Crate buffs (double damage / low gravity / fast walk) last
            // until the collecting team's turn is over
            finishedTeam.buffs = {};
        }

        const startTeam = this.currentTeamIndex;
        do {
            this.currentTeamIndex = (this.currentTeamIndex + 1) % this.game.teams.length;
        } while (!this.game.teams[this.currentTeamIndex].isAlive() &&
            this.currentTeamIndex !== startTeam);

        this.currentKoalaIndex = this.game.teams[this.currentTeamIndex].currentKoalaIndex;

        log.debug(`🔄 Turn: ${this.game.teams[prevTeam].name} → ${this.game.teams[this.currentTeamIndex].name}`);
    }

    endTurn() {
        // Clear any in-progress charging/blowtorch so the power bar
        // doesn't stay stuck on screen when a turn ends mid-action
        this.game.cleanupTurnInputState();
        this.phase = 'damage';
        this.processDamage();
    }

    nextTurn() {
        this.nextTeam();
        this.startTurn();
    }

    processDamage() {
        // Once per turn: a timeout racing a tool's own end-of-turn (blowtorch,
        // rope, a dying active koala) must not poison / advance twice
        if (this.damageProcessed) return;
        this.damageProcessed = true;

        // Sudden death tightens the screws each turn (poison + rising water)
        // before we tally up who died this turn.
        if (this.suddenDeathActive) {
            // Poison is nobody's kill (not the player whose turn just ended)
            if (this.game.stats) this.game.stats.withoutAttacker(() => this.applySuddenDeathEscalation());
            else this.applySuddenDeathEscalation();
        }

        // Koalas at 0 HP die via the WA-style self-destruct sequence
        // (Game.updateDeathSequences); here we only need to know whether any
        // are on their way out so the settle wait allows for the fireworks.
        const anyDying = this.game.teams.some(team =>
            team.koalas.some(k => k.isAlive && (k.isDying || k.health <= 0))
        );

        this.game.updateTeamHealth();

        // Game over when every surviving team is on the same side (allied
        // teams share an alliance colour, so a 2v2 ends when one colour
        // falls) — but let pending death explosions play out first (they
        // can change the tally)
        const aliveTeams = this.game.teams.filter(t => t.isAlive());
        if (!anyDying && this.game.countAliveAlliances(aliveTeams) <= 1) {
            this.game.runAfterInstantReplay(() => this.game.endGame(aliveTeams[0] || null));
            return;
        }

        // Wait for knocked-back koalas to land and dying ones to detonate
        // before handing over the turn, instead of switching mid-flight
        this.settleWaitElapsed = 0;
        this.settleForTurn = this.turnCounter;
        this.game.scheduleDelayedAction(anyDying ? 1200 : 300, () => this.waitForSettle());
    }

    /**
     * Poll until all koalas have settled (or a timeout passes), then next turn
     */
    waitForSettle() {
        if (this.game.isGameOver) return;
        // A newer turn already started while this chain was pending — don't
        // advance a second time
        if (this.settleForTurn !== this.turnCounter) return;

        const game = this.game;
        const waterLevel = game.waterLevel;
        const allSettled = game.teams.every(team =>
            team.koalas.every(k =>
                !k.isAlive ||
                (!k.isDying && k.health > 0 && (k.onGround || k.y > waterLevel))
            )
        ) &&
            // Chain reactions still going: flying debris/mines, the death-cam
            // linger, or a drum whose fuse is burning
            !game.hasBlockingProjectiles() &&
            !game.deathHoldActive() &&
            // A shot-up crate whose blast hasn't gone off yet
            !game.delayedActions.some(a => a.holdsTurn) &&
            !game.oilDrums.some(d => d.detonated || d.igniteTimer > 0);

        this.settleWaitElapsed = (this.settleWaitElapsed || 0) + 0.25;

        // Generous timeout: death explosions can chain (koala → mine → drum
        // → another koala), and deaths now play one at a time under the
        // death-cam, so each adds its own fuse + linger
        const timedOut = !allSettled && this.settleWaitElapsed > 12;
        if (allSettled || timedOut) {
            // Out of time: koalas still waiting to die go now, so the alive
            // tally below is final and no 0-HP koala gets a turn
            if (timedOut) game.finishPendingDeaths();
            this.applyFallDamage();

            // Late fall damage / drowning kills go through the death
            // sequence (Game.updateDeathSequences) — no direct die() here
            this.game.updateTeamHealth();

            // A killing turn gets its instant replay before play moves on
            const aliveTeams = this.game.teams.filter(t => t.isAlive());
            if (this.game.countAliveAlliances(aliveTeams) <= 1) {
                this.game.runAfterInstantReplay(() => this.game.endGame(aliveTeams[0] || null));
                return;
            }

            this.game.runAfterInstantReplay(() => this.nextTurn());
        } else {
            this.game.scheduleDelayedAction(250, () => this.waitForSettle());
        }
    }

    applyFallDamage() {
        for (const team of this.game.teams) {
            for (const koala of team.koalas) {
                // Physics.js now applies fall damage INSTANTLY upon landing.
                // Physics.js also handles ring-out deaths.
                // Therefore, TurnManager only needs to reset the fall tracking variables
                // at the end of the turn to prepare for the next.
                koala.fallDistance = 0;
                koala.maxFallDistance = 0;
                koala.peakY = koala.y;
            }
        }
        // Force one last UI update just in case health changed right at turn end
        this.game.updateTeamHealth();
    }

    updateTurnTimer(dt) {
        if (this.game.isGameOver) return;
        // Clock stops while a death plays out — the player shouldn't lose
        // time (or move unseen) while the camera is away on the death-cam
        if (this.game.deathHoldActive()) return;

        // Count down turn timer
        this.turnTimer -= dt;

        // Update UI
        const timerEl = this.game.dom.elements.turnTimer;
        if (timerEl) {
            this.setTimerText(timerEl, this.turnTimer);

            if (this.turnTimer <= 5 && !timerEl.classList.contains('low-time')) {
                timerEl.classList.add('low-time');
                // Note: this is just the per-turn "last 5 seconds" warning. The visual
                // low-time class plus the per-second beep (Game.playTimerTick) convey it.
                // Do NOT switch the background theme here — doing so flipped the soundtrack
                // between battle and sudden-death on every turn.
            }
        }

        // Time up?
        if (this.turnTimer <= 0) {
            log.debug('⏰ Time is up!');
            this.endTurn();
        }
    }

    startRetreat() {
        this.phase = 'retreat';
        this.retreatTimer = this.retreatTime;

        // Update UI
        const timerEl = this.game.dom.elements.turnTimer;
        if (timerEl) {
            timerEl.classList.add('retreat-mode');
            this.setTimerText(timerEl, this.retreatTimer);
        }

        log.debug('🏃 Retreat phase started!');
    }

    updateRetreat(dt) {
        if (this.game.isGameOver) return;
        // Retreat clock also holds while the death-cam is showing a kill
        if (this.game.deathHoldActive()) return;

        this.retreatTimer -= dt;
        // Nobody left to retreat (caught by the shot, or drowned running)
        if (!this.game.getCurrentKoala()?.isAlive) this.retreatTimer = 0;

        // Update UI
        const timerEl = this.game.dom.elements.turnTimer;
        if (timerEl) this.setTimerText(timerEl, this.retreatTimer);

        // End retreat when time is up
        if (this.retreatTimer <= 0) {
            // Before ending retreat, see if any projectiles are still active
            // If they are, switch back to 'projectile' phase until they land.
            // Use hasBlockingProjectiles (not length) so inert map hazards like
            // resting landmines/duds don't bounce us back and loop retreat.
            if (this.game.hasBlockingProjectiles()) {
                this.phase = 'projectile';
                this.retreatUsed = true;
            } else {
                this.endTurn();
            }
        }
    }
}
