/**
 * Game Engine - Core game loop and state management
 */

import { Terrain } from './Terrain.js';
import { Physics } from './Physics.js';
import { Renderer } from './Renderer.js';
import { WeaponManager } from '../weapons/WeaponManager.js';
import { InputManager } from './InputManager.js';
import { EventEmitter } from '../utils/EventEmitter.js';
import { globalAudioManager } from './AudioManager.js';
import { LootManager } from './LootManager.js';
import { SpatialGrid } from './SpatialGrid.js';
import { DOMCache } from '../utils/DOMCache.js';
import { TurnManager } from './TurnManager.js';
import { WeatherSystem } from './WeatherSystem.js';
import { sanitizeScheme } from '../utils/GameScheme.js';
import { TEAM_COLOR_LABELS } from '../utils/TeamColors.js';
import {
    LIVE_TURN_PHASES, DAMAGE_RADIUS_SCALE, DAMAGE_CORE_FRACTION, ROPE_HAND_OFFSET, ROPE_MIN_LENGTH, FIXED_DT
} from './GameConstants.js';
import { ReplayRecorder, ReplayPlayer } from '../replay/Replay.js';
import { InstantReplay } from '../replay/InstantReplay.js';
import { RenderInterpolator } from './RenderInterpolator.js';
import { MatchStats } from './MatchStats.js';
import { log } from '../utils/Logger.js';
import { SpawnSystem } from './game/SpawnSystem.js';
import { ProjectileSystem } from './game/ProjectileSystem.js';
import { Effects } from './game/Effects.js';
import { DeathSystem } from './game/DeathSystem.js';
import { HazardSystem } from './game/HazardSystem.js';
import { RopeSystem } from './game/RopeSystem.js';
import { ToolWeapons } from './game/ToolWeapons.js';
import { Firing } from './game/Firing.js';
import { CameraSystem } from './game/CameraSystem.js';
import { HUD } from './game/HUD.js';
import { Control } from './game/Control.js';

export class Game extends EventEmitter {
    // Gameplay constants (defined in GameConstants.js, mirrored here for
    // existing Game.X call sites)
    static LIVE_TURN_PHASES = LIVE_TURN_PHASES;
    static DAMAGE_RADIUS_SCALE = DAMAGE_RADIUS_SCALE;
    static DAMAGE_CORE_FRACTION = DAMAGE_CORE_FRACTION;
    static ROPE_HAND_OFFSET = ROPE_HAND_OFFSET;
    static ROPE_MIN_LENGTH = ROPE_MIN_LENGTH;

    constructor(canvas, options = {}) {
        super();

        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.options = options;

        // Match-rule scheme (health, timers, ammo, hazards, crates, sudden
        // death). Online guests receive the host's scheme inside initialState.
        // MUST be set before WeaponManager is constructed — createWeapons()
        // reads scheme ammo/delay overrides off this.game.scheme.
        this.scheme = sanitizeScheme(options.scheme || options.initialState?.scheme);

        // Game dimensions
        this.worldWidth = 2400;
        this.worldHeight = 1200;

        // Current water-surface Y. Constant during normal play; sudden death
        // raises it (decreasing Y) each turn. Single source of truth for
        // drowning (Physics), rendering (Renderer) and turn-settle checks.
        this.waterLevel = this.worldHeight - 60;

        // Resize canvas
        this.handleResize();

        // Core systems
        this.terrain = new Terrain(this.worldWidth, this.worldHeight);
        this.physics = new Physics(this);
        this.renderer = new Renderer(this);
        this.weaponManager = new WeaponManager(this);
        this.inputManager = new InputManager(this);
        this.audioManager = globalAudioManager;

        // Spatial partitioning for efficient collision detection
        // Cell size of 100px works well for our entity sizes
        this.spatialGrid = new SpatialGrid(this.worldWidth, this.worldHeight, 100);

        // Game state
        this.teams = [];
        this.projectiles = [];
        // Active ninja-rope session (null when nobody is roping). See
        // startRope/updateRope — the rope is not a projectile.
        this.ropeState = null;
        this.particles = [];
        this.maxParticles = 200; // Performance: limit particle count

        // Object pooling for projectiles (performance optimization)
        this.projectilePool = [];
        this.particlePool = [];
        this.maxPoolSize = 50;

        this.wind = 0; // -1 to 1

        this.isPaused = false;
        this.isGameOver = false;

        // Initialize turn manager which holds turn state
        this.turnManager = new TurnManager(this);

        // Delayed action queue (replaces setTimeout for better performance)
        this.delayedActions = [];

        // Multi-shot weapon tracking (shotgun)
        this.shotgunShotsRemaining = 0;

        // Homing missile target marker, placed by clicking before firing
        // (WA-style: cleared at the start of every turn)
        this.homingTarget = null;

        // Burning patches of ground (petrol bomb / napalm strike)
        this.firePatches = [];

        // Explosive oil drums scattered on the map (WA-style hazards).
        // Landmines are stationary Projectiles and live in this.projectiles.
        this.oilDrums = [];

        // Gravestones left where koalas self-destructed (y = base of stone)
        this.graves = [];

        // Death-cam: while a koala works through its self-destruct the camera
        // cuts to it, then lingers briefly on the blast. Turn/retreat timers
        // hold for the duration so the death is actually seen instead of
        // playing off-screen behind the shooter.
        this.deathCamX = 0;
        this.deathCamY = 0;
        this.deathCamTimer = 0;

        // Kamikaze dash state (null when inactive)
        this.kamikazeState = null;

        // Camera
        this.camera = {
            x: 0,
            y: 0,
            zoom: 1.1, // Default zoom at 110% to fill screen
            targetX: 0,
            targetY: 0
        };

        // Smooth motion between simulation steps (nothing to draw headless)
        this.interpolator = options.headless ? null : new RenderInterpolator();
        this.renderAlpha = 1;

        // Animation
        this.lastTime = 0;
        this.animationId = null;

        // Online match: the LockstepSession that feeds this simulation the
        // turn owner's input and decides when a frame may be stepped. Set by
        // the app shell after construction; null for local games.
        this.net = null;
        // Local game (single player / hotseat / replay) as opposed to online
        this.isPractice = options.isPractice || false;

        // Replays (local games only): watching one feeds recorded input back
        // in (ReplayPlayer); playing a local match records it (ReplayRecorder).
        // Both are (re)built in start() so a rematch records afresh.
        this.isReplay = !!options.replay;
        this.replayPlayer = null;
        this.replayRecorder = null;
        this.instantReplay = null;

        // Wall-clock speed multiplier for the render loop (replay fast-forward).
        // The simulation itself always steps at FIXED_DT.
        this.timeScale = 1;

        // DOM Cache - eliminates querySelector bottleneck
        this.dom = new DOMCache();
        this.dom.init(); // Cache all DOM references once

        // Loot crate system (replaces old powerups)
        this.lootManager = new LootManager(this);

        // CPU brain for single player — created in createTeams when any
        // team config is flagged isCPU (local games only, never online)
        this.aiController = null;

        // Atmospheric weather particles (cosmetic, theme-driven, local-only)
        this.weather = new WeatherSystem(this);
    }

    /**
     * Start the game
     */
    async start() {
        // A rematch/reset can call start() again while an earlier start is
        // still awaiting its custom map: only the newest one may continue
        const startToken = this._startToken = (this._startToken || 0) + 1;

        // Initialize audio (requires user interaction)
        this.audioManager.init();
        this.audioManager.resetTheme?.('battle');

        // Apply the match scheme: timers, sudden death and crate behavior.
        // (Weapon ammo/delays are applied inside createWeapons; health, wind,
        // hazards and damage are read live from this.scheme where they act.)
        const scheme = this.scheme;
        this.turnManager.defaultTurnTime = scheme.turnTime;
        this.turnManager.retreatTime = scheme.retreatTime;
        this.turnManager.suddenDeathTime = scheme.suddenDeathTime === -1 ? Infinity : scheme.suddenDeathTime;
        this.turnManager.suddenDeathHealthCap = scheme.suddenDeathHealthCap;
        this.turnManager.suddenDeathDecay = scheme.suddenDeathDecay;
        this.turnManager.waterRisePerTurn = scheme.waterRisePerTurn;
        this.lootManager.crateDropChance = scheme.crateDropChance;
        this.lootManager.maxCratesOnMap = scheme.maxCratesOnMap;

        // Reset per-match turn / sudden-death state so a rematch starts fresh
        this.turnManager.suddenDeathActive = false;
        this.turnManager.roundNumber = 1;
        this.turnManager.lastTeamIndex = -1;
        this.turnManager.turnTime = this.turnManager.defaultTurnTime;
        this.turnManager.elapsedGameTime = 0;
        this.turnManager.turnCounter = 0;
        this.waterLevel = this.worldHeight - 60;

        // Match seed: from the host online, fixed for missions, else random
        // (?? not ||: a seed of 0 must not silently become a local random one)
        const initialState = this.options.initialState;
        // options.seed: fixed seed for single-player missions (reproducible maps)
        this.gameSeed = initialState?.seed ?? this.options.seed ?? Math.floor(Math.random() * 1000000);
        log.debug('🎲 Game seed:', this.gameSeed);

        // Create seeded random function for consistent results
        this.seededRandom = this.createSeededRandom(this.gameSeed);

        // Side streams, derived from the same seed but never sharing draws
        // with the shared stream above. hostRandom: loot crates and oil-drum
        // fuses. aiRandom: CPU decisions. Seeding them (instead of
        // Math.random) keeps the whole simulation reproducible, which online
        // lockstep, replays and the determinism tests all rely on.
        this.hostRandom = this.createSeededRandom((this.gameSeed ^ 0x5BD1E995) >>> 0);
        this.aiRandom = this.createSeededRandom((this.gameSeed ^ 0x27D4EB2D) >>> 0);

        // Simulation clock: fixed steps taken and seconds simulated
        this.interpolator?.reset();
        this.frame = 0;
        this.simTime = 0;

        // WA-style instant replay of killing shots (local games only)
        this.instantReplay?.destroy();
        this.instantReplay = InstantReplay.isEnabledFor(this) ? new InstantReplay(this) : null;

        if (this.isReplay) {
            this.replayPlayer = new ReplayPlayer(this, this.options.replay);
        } else if (this.isPractice && this.options.recordReplay !== false) {
            this.replayRecorder = new ReplayRecorder(this, this.options.replayMeta);
        }

        // Reset camera to default zoom and position
        this.camera.zoom = 1.1; // 110% to fill screen
        this.camera.userZoom = 1.1;
        this.cameraManualTurn = -1;
        this.cameraManualFrame = -Infinity;
        this.camera.x = 0;
        this.camera.y = 0;
        this.camera.targetX = 0;
        this.camera.targetY = 0;

        // Generate or load terrain
        if (this.options.customMap) {
            // Load custom map from editor
            await this.loadCustomMap(this.options.customMap);
            if (startToken !== this._startToken || this.destroyed) return;
        } else {
            // Same seed, same map — on every client and in every replay
            this.terrain.setSeededRandom(this.seededRandom);
            // Generate terrain procedurally
            this.terrain.generate();
        }

        // Looping map ambience matching the terrain theme (cosmetic,
        // local-only; no-op for custom maps where theme is null)
        this.audioManager.playAmbient(this.terrain.theme?.id);

        // Fresh statistics for this match (createTeams wires the hooks)
        this.stats = new MatchStats(this);

        // Create teams
        this.createTeams();

        // Scatter WA-style hazards (landmines + oil drums) once the koalas
        // are placed. Seeded, so every client builds the same minefield.
        this.spawnMapHazards();

        // Randomize wind (using seeded random for sync)
        this.randomizeWind();

        // Start match with a 3-second countdown
        this.phase = 'countdown';
        this.countdownTimer = 3.5; // (3, 2, 1, GO!)

        // Start game loop (headless games are stepped by their owner)
        this.lastTime = performance.now();
        if (!this.options.headless) {
            this.gameLoop();
        }

        // Online, the match must keep moving while our tab is in the
        // background (requestAnimationFrame stops there). Headless games
        // are stepped by whoever owns them.
        if (this.net && !this.options.headless) {
            this.startBackgroundTimer();
        }

        log.debug('🎮 Game started!');
    }

    // Proxy properties to TurnManager
    get currentTeamIndex() { return this.turnManager.currentTeamIndex; }
    set currentTeamIndex(v) { this.turnManager.currentTeamIndex = v; }
    get currentKoalaIndex() { return this.turnManager.currentKoalaIndex; }
    set currentKoalaIndex(v) { this.turnManager.currentKoalaIndex = v; }
    get turnTime() { return this.turnManager.turnTime; }
    set turnTime(v) { this.turnManager.turnTime = v; }
    get turnTimer() { return this.turnManager.turnTimer; }
    set turnTimer(v) { this.turnManager.turnTimer = v; }
    get phase() { return this.turnManager.phase; }
    set phase(v) { this.turnManager.phase = v; }
    get countdownTimer() { return this.turnManager.countdownTimer; }
    set countdownTimer(v) { this.turnManager.countdownTimer = v; }
    get retreatTime() { return this.turnManager.retreatTime; }
    set retreatTime(v) { this.turnManager.retreatTime = v; }
    get retreatTimer() { return this.turnManager.retreatTimer; }
    set retreatTimer(v) { this.turnManager.retreatTimer = v; }
    get projectileGraceTimer() { return this.turnManager.projectileGraceTimer; }
    set projectileGraceTimer(v) { this.turnManager.projectileGraceTimer = v; }

    /**
     * Create a seeded random number generator
     */
    createSeededRandom(seed) {
        // mulberry32: fast, well-distributed PRNG with a full 32-bit state.
        // Deterministic for a given seed, so every client and every replay
        // draws the same numbers.
        let s = (Math.floor(seed) || 1) >>> 0;
        const rand = () => {
            s = (s + 0x6D2B79F5) >>> 0;
            let t = s;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        // The stream's position, for multiplayer snapshots (StateSync)
        rand.getState = () => s;
        rand.setState = (state) => { s = state >>> 0; };
        return rand;
    }

    /**
     * Derive an independent RNG from the shared seeded stream with a single
     * draw (taken at weapon fire / projectile creation), so impact-time
     * effects can roll as many dice as they like without moving the shared
     * stream that wind, spread and duds depend on.
     */
    makeSubRandom(rand = this.seededRandom) {
        if (!rand) return Math.random;
        const seed = Math.floor(rand() * 0xFFFFFFFF);
        return this.createSeededRandom(seed);
    }

    /**
     * Per-projectile effect RNG, seeded when the projectile was created.
     * Used for impact-spawned effects: cluster fragments and fire patches.
     */
    getProjectileEffectRand(projectile) {
        if (!projectile._effectRand) {
            projectile._effectRand = projectile.effectSeed !== undefined
                ? this.createSeededRandom(projectile.effectSeed)
                : (this.seededRandom || Math.random);
        }
        return projectile._effectRand;
    }

    /**
     * Load a custom map from map editor data
     */
    loadCustomMap(mapData) {
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                // Clear the terrain canvas
                this.terrain.ctx.clearRect(0, 0, this.terrain.width, this.terrain.height);

                // Draw the custom terrain
                this.terrain.ctx.drawImage(img, 0, 0);

                // Update collision mask from the visual terrain
                this.terrain.updateCollisionMask();

                // Safety net: a custom map saved as a fully-opaque image (before
                // the editor auto-converted imports) has no air to play in.
                // Convert it to a playable mask on the fly.
                const converted = this.terrain.ensurePlayableTerrain();

                // Store custom background color
                if (mapData.backgroundColor) {
                    this.customBackgroundColor = mapData.backgroundColor;
                }

                // Store map bounds (for teleport/spawn validation)
                // Use provided bounds or fall back to calculating them.
                // If we just converted an opaque map, its saved bounds describe
                // the old (solid) terrain, so recompute them from the new mask.
                if (mapData.mapBounds && !converted) {
                    this.mapBounds = mapData.mapBounds;
                    log.debug(`📐 Using exported map bounds: Top=${this.mapBounds.topY}, Bottom=${this.mapBounds.bottomY}`);
                } else {
                    if (converted) {
                        log.debug('🩹 Converted fully-opaque map to a playable terrain mask');
                    }
                    // Fallback: calculate bounds from terrain (for older maps)
                    this.mapBounds = {
                        topY: this.terrain.getMapTopBoundary(),
                        bottomY: this.worldHeight - 100,
                        waterLevel: this.worldHeight - 60
                    };
                    log.debug(`📐 Calculated map bounds: Top=${this.mapBounds.topY}`);
                }

                log.debug('🗺️ Custom map loaded:', mapData.name);
                resolve();
            };
            img.onerror = () => {
                console.error('Failed to load custom map image');
                // Fall back to generated terrain — seeded like any other
                // generated map so every client / replay builds the same one
                this.terrain.setSeededRandom(this.seededRandom);
                this.terrain.generate();
                this.mapBounds = { topY: 0, bottomY: this.worldHeight, waterLevel: this.worldHeight - 60 };
                resolve();
            };
            img.src = mapData.terrain;
        });
    }

    /**
     * Rebuild the spatial grid with all entities
     */
    rebuildSpatialGrid() {
        // Only koalas are ever queried. ALL of them (alive and dead) go in so
        // dead bodies can be flung by explosions — but exploded koalas are
        // gone (only their gravestone remains).
        const grid = this.spatialGrid;
        grid.clear();
        for (const team of this.teams) {
            for (const koala of team.koalas) {
                if (!koala.vanished) grid.insert(koala);
            }
        }
    }

    /**
     * Main game loop
     */
    gameLoop(currentTime = 0) {
        if (this.isGameOver && !this.victoryDance) return;

        // Whatever goes wrong in one frame must not end the match: report
        // it and try again on the next one
        try {
            this.runFrame(currentTime);
            this.frameErrors = 0;
        } catch (e) {
            this.frameErrors = (this.frameErrors || 0) + 1;
            // (an error that keeps coming back would flood the console)
            if (this.frameErrors <= 3) console.error('Error in the game loop:', e);
        }
        if (this.destroyed) return;
        this.animationId = requestAnimationFrame((t) => this.gameLoop(t));
    }

    /** One pass of the main loop: step the world as time allows, then draw. */
    runFrame(currentTime) {

        // On first frame, currentTime is 0 (default) which would cause negative dt
        // Skip update on first frame to let requestAnimationFrame provide real time
        let deltaTime = 0;
        if (currentTime > 0 && this.lastTime > 0) {
            // rAF timestamps can run slightly behind performance.now()
            deltaTime = Math.max(0, (currentTime - this.lastTime) / 1000);
        }
        this.lastTime = currentTime;
        this.lastLoopAt = currentTime; // tells the background timer we're alive

        // Fixed timestep definitions
        if (this.fixedAccumulator === undefined) this.fixedAccumulator = 0;
        // Cap max catch-up time to 1.0s (60 frames) to preserve determinism during heavy lag spikes
        if (deltaTime > 1.0) deltaTime = 1.0;
        // Paused time isn't owed to the simulation (no burst on unpause)
        this.fixedAccumulator = this.isPaused ? 0 : this.fixedAccumulator + deltaTime * this.timeScale;
        // Cap catch-up so a fast-forwarded replay can't stall the tab
        this.fixedAccumulator = Math.min(this.fixedAccumulator, FIXED_DT * 60 * this.timeScale);

        // Game over: only the victory dance animates until the results show
        if (this.victoryDance) {
            this.updateVictoryDance(Math.min(deltaTime, 0.05));
            this.renderAlpha = 1;
            this.render();
            return;
        }

        // Instant replay: the simulation is frozen while the last turn
        // plays back (InstantReplay draws its own frames)
        if (this.instantReplay?.isPlaying()) {
            this.fixedAccumulator = 0;
            this.instantReplay.tick(deltaTime);
            return;
        }

        // Performance debugging
        if (window.debugPerformance) {
            const frameStart = performance.now();
            let updateTime = 0, renderTime = 0;

            if (!this.isPaused) {
                const t0 = performance.now();
                this.stepSimulation();
                updateTime = performance.now() - t0;
            }

            const t1 = performance.now();
            this.render();
            renderTime = performance.now() - t1;

            const frameTime = performance.now() - frameStart;

            // Track frame times
            this.frameTimes = this.frameTimes || [];
            this.frameTimes.push(frameTime);
            if (this.frameTimes.length > 60) this.frameTimes.shift();

            // Log if frame took too long (>10ms for detailed, >50ms for basic)
            const threshold = window.debugPerformanceDetail ? 10 : 50;
            if (frameTime > threshold) {
                console.warn(`⚠️ LAG: ${frameTime.toFixed(1)}ms (Update: ${updateTime.toFixed(1)}ms, Render: ${renderTime.toFixed(1)}ms) | Phase: ${this.phase} | Projectiles: ${this.projectiles.length}`);
            }

            // Log average every 60 frames
            this.perfFrameCount = (this.perfFrameCount || 0) + 1;
            if (this.perfFrameCount % 60 === 0) {
                const avg = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
                const max = Math.max(...this.frameTimes);
                log.debug(`📊 Avg: ${avg.toFixed(2)}ms (${(1000 / avg).toFixed(0)} FPS) | Max: ${max.toFixed(1)}ms`);
            }
        } else {
            // Normal loop (no debugging overhead)
            if (!this.isPaused) this.stepSimulation();
            this.render();
        }
    }

    /**
     * Run the simulation steps the accumulated time allows. A local game
     * simply steps; an online game asks the lockstep session, which only
     * lets a frame run once its input is known (see LockstepSession.pump).
     */
    stepSimulation() {
        if (this.net) {
            this.fixedAccumulator = this.net.pump(this.fixedAccumulator);
        } else {
            while (this.fixedAccumulator >= FIXED_DT && !this.simFrozen()) {
                // Taken off first: a step that throws is skipped, not retried
                this.fixedAccumulator -= FIXED_DT;
                this.update(FIXED_DT);
            }
        }
        // How far the clock is into the step that comes next: the frame is
        // drawn that far between the last two steps
        this.renderAlpha = Math.min(1, this.fixedAccumulator / FIXED_DT);
    }

    /**
     * True while something outside the simulation (an instant replay) holds
     * it still. Steps must not run then, or the turn would move on unseen.
     */
    simFrozen() {
        return !!this.instantReplay?.isPlaying();
    }

    /**
     * Run `fn` (the next turn / game over) — after the instant replay of the
     * turn that just ended, if that turn killed someone.
     */
    runAfterInstantReplay(fn) {
        if (this.instantReplay?.shouldPlay()) {
            this.instantReplay.play(fn);
        } else {
            this.instantReplay?.discard();
            fn();
        }
    }

    /**
     * Online matches must keep stepping when the render loop stops:
     * requestAnimationFrame is suspended in a background tab, a minimised
     * or fully covered window, and some embedded views — and if it is our
     * turn, everyone else is waiting on the frames we produce.
     *
     * A plain timer watches the render loop and takes over the stepping
     * whenever it has gone quiet (rather than trusting document.hidden,
     * which not every one of those cases reports).
     */
    startBackgroundTimer() {
        if (this.fallbackTimerId) return;
        this.lastLoopAt = performance.now();

        this.fallbackTimerId = setInterval(() => {
            if (this.isGameOver) {
                this.stopFallbackTimer();
                return;
            }

            // The render loop is alive: it does the stepping
            const now = performance.now();
            if (now - this.lastLoopAt < 250) return;

            // (lastTime is 0 until the render loop has run once)
            let deltaTime = this.lastTime > 0 ? (now - this.lastTime) / 1000 : 0;
            this.lastTime = now;

            if (this.fixedAccumulator === undefined) this.fixedAccumulator = 0;
            // Timers are throttled to about one a second in the background
            deltaTime = Math.max(0, Math.min(deltaTime, 1.5));
            this.fixedAccumulator += deltaTime;

            if (!this.isPaused) this.stepSimulation();
            // No rendering: nobody is looking
        }, 50);
    }

    /**
     * Stop the fallback timer
     */
    stopFallbackTimer() {
        if (this.fallbackTimerId) {
            clearInterval(this.fallbackTimerId);
            this.fallbackTimerId = null;
        }
    }

    /**
     * Update game state
     */
    update(dt) {
        // Cap delta time to prevent physics issues (also clamp negative values)
        dt = Math.max(0, Math.min(dt, 0.05));
        this.interpolator?.capture(this);

        // Replay playback feeds the recorded input commands for this frame
        // before simulating it (exactly where they happened when recorded).
        // A recording that stops before the match ended (it can't, normally)
        // halts there instead of running on with nobody at the controls.
        if (this.replayPlayer) {
            if (this.frame >= (this.options.replay.frames ?? Infinity) && !this.isGameOver) {
                if (!this.replayEnded) {
                    this.replayEnded = true;
                    this.isPaused = true;
                    this.emit('replayEnded');
                }
                return;
            }
            this.replayPlayer.beforeFrame(this.frame);
        }
        this.frame++;
        this.simTime += dt;

        // Accumulate elapsed match time (drives the sudden-death trigger). Excludes
        // the opening countdown so the clock starts when play actually begins.
        if (this.phase !== 'countdown' && !this.isGameOver) {
            this.turnManager.elapsedGameTime += dt;
        }

        // If the koala whose turn it is has died mid-turn — usually by walking,
        // jumping or drilling into the water — don't let the timer keep ticking on
        // a corpse the player can still nudge around. Hand the turn over right
        // away.
        if (!this.isGameOver && Game.LIVE_TURN_PHASES.includes(this.phase)) {
            const activeKoala = this.getCurrentKoala();
            if (activeKoala && !activeKoala.isAlive) {
                this.endTurn();
                return;
            }
        }

        // Detailed profiling when debugging
        const profile = window.debugPerformance && window.debugPerformanceDetail;
        let t0, t1;

        switch (this.phase) {
            case 'countdown':
                this.countdownTimer -= dt;
                if (this.countdownTimer <= 0) {
                    this.startTurn();
                }
                break;
            // Each timed phase re-checks the phase after the clock ticks: a
            // timeout ends the turn (phase 'damage'), and the phase update
            // must not then run on and start a second end-of-turn.
            case 'aiming':
                this.updateTurnTimer(dt);
                if (this.phase === 'aiming') this.updateAiming(dt);
                break;
            case 'firing':
                this.updateTurnTimer(dt);
                if (this.phase === 'firing') this.updateFiring(dt);
                break;
            case 'armed':
                // Aim is locked in; player can still fine-tune aim before firing
                this.updateTurnTimer(dt);
                if (this.phase === 'armed') this.updateAiming(dt);
                break;
            case 'blowtorch':
                this.updateTurnTimer(dt);
                if (this.phase === 'blowtorch') this.updateBlowtorch(dt);
                break;
            case 'rope':
                // Ninja rope: hook flight or swinging. The turn clock keeps
                // ticking — roping eats your turn time like walking does.
                this.updateTurnTimer(dt);
                if (this.phase === 'rope') this.updateRope(dt);
                break;
            case 'drill':
                this.updateDrill(dt);
                break;
            case 'retreat':
                this.updateRetreat(dt);
                break;
            case 'damage':
                // Handled by processDamage's delayed actions
                break;
        }

        // Fresh koala positions for this frame's blast/proximity queries
        // (the phase update above may have moved the active koala)
        this.rebuildSpatialGrid();

        // Kamikaze dash moves the koala through terrain until it detonates
        if (this.kamikazeState) {
            this.updateKamikaze(dt);
        }

        // Burning ground keeps cooking across phases (and turns)
        this.updateFirePatches(dt);

        // Oil drums: burn-down fuses and falling when ground is destroyed
        this.updateOilDrums(dt);

        // WA-style deaths: koalas at 0 HP panic briefly, then self-destruct
        this.updateDeathSequences(dt);

        // Gravestones fall when the ground under them is blown away
        this.updateGraves(dt);

        // Always update projectiles/traps (mines need to work even during aiming)
        if (profile) t0 = performance.now();
        this.updateProjectiles(dt);
        if (profile) { t1 = performance.now(); if (t1 - t0 > 2) log.debug(`  📦 Projectiles: ${(t1 - t0).toFixed(1)}ms`); }

        // Update physics for all entities
        if (profile) t0 = performance.now();
        this.physics.update(dt);
        if (profile) { t1 = performance.now(); if (t1 - t0 > 2) log.debug(`  ⚙️ Physics: ${(t1 - t0).toFixed(1)}ms`); }

        // Update spatial grid after physics (entities may have moved)
        if (profile) t0 = performance.now();
        this.rebuildSpatialGrid();
        if (profile) { t1 = performance.now(); if (t1 - t0 > 2) log.debug(`  🗺️ SpatialGrid: ${(t1 - t0).toFixed(1)}ms`); }

        // Update particles
        if (profile) t0 = performance.now();
        this.updateParticles(dt);
        if (profile) { t1 = performance.now(); if (t1 - t0 > 2) log.debug(`  ✨ Particles: ${(t1 - t0).toFixed(1)}ms`); }

        // Ambient weather (cosmetic, wind-driven)
        this.weather.update(dt);

        // Update loot crates
        if (profile) t0 = performance.now();
        this.lootManager.update(dt);
        if (profile) { t1 = performance.now(); if (t1 - t0 > 2) log.debug(`  📦 Loot: ${(t1 - t0).toFixed(1)}ms`); }

        // Update koala animations (backflip etc) and state
        this.updateKoalaAnimations(dt);

        // Update individual koalas (timers, etc)
        this.teams.forEach(team => {
            team.koalas.forEach(koala => {
                if (koala.isAlive) koala.update(dt);
            });
        });

        // Process delayed actions (replaces setTimeout - no more timer fired lag!)
        this.updateDelayedActions(dt);

        // Death-cam linger countdown
        if (this.deathCamTimer > 0) this.deathCamTimer -= dt;

        // CPU turns: the AI drives the current koala through the same APIs
        // the player would (runs across phases so it can walk during retreat).
        // AI pauses along with player input while a death plays out.
        if (this.aiController && !this.deathHoldActive()) {
            this.aiController.update(dt);
        }

        // Update UI states based on input
        this.inputManager.update(dt);

        // Smooth camera movement
        this.updateCamera(dt);

        // Instant replay records what this frame looked like
        this.instantReplay?.captureFrame();
    }

    /**
     * Update during aiming phase
     */
    updateAiming(dt) {
        const koala = this.getCurrentKoala();
        if (!koala) return;

        // Handle input for movement and aiming
        this.inputManager.updateAiming(koala, dt);
    }

    updateKoalaAnimations(dt) {
        for (const team of this.teams) {
            for (const koala of team.koalas) {
                if (!koala.isAlive) continue;

                // Animate backflip rotation - one clean somersault, then hold
                // upright through the rest of the descent (no more wild 4+ spins
                // that snap back to upright on landing).
                if (koala.isBackflipping && !koala.onGround) {
                    koala.backflipRotation = Math.min(
                        koala.backflipRotation + 9 * dt, // rad/s
                        Math.PI * 2                       // cap at one full flip
                    );
                }

                // Animate melee swing
                if (koala.isSwinging) {
                    koala.swingProgress += 6 * dt; // Animation speed
                    if (koala.swingProgress >= 1) {
                        koala.isSwinging = false;
                        koala.swingProgress = 0;
                    }
                }
            }
        }
    }

    /**
     * Schedule a delayed action (replaces setTimeout for game loop integration).
     * `holdsTurn`: the next turn must not start before it has run.
     */
    scheduleDelayedAction(delay, callback, { holdsTurn = false } = {}) {
        this.delayedActions.push({
            delay: delay / 1000, // Convert ms to seconds
            callback: callback,
            holdsTurn
        });
    }

    /**
     * Update delayed actions (processes in main loop with deltaTime)
     */
    updateDelayedActions(dt) {
        // Take due actions out of the list BEFORE running them: a callback may
        // reset the game (replacing the list) or throw, and either must not
        // leave a stale entry behind to run again.
        // Actions due on the same frame run in the order they were scheduled.
        const list = this.delayedActions;
        let due = null;
        let kept = 0;
        for (const action of list) {
            action.delay -= dt;
            if (action.delay <= 0) (due ||= []).push(action);
            else list[kept++] = action;
        }
        if (!due) return;
        list.length = kept;
        for (const action of due) {
            if (this.delayedActions !== list) return; // reset() mid-dispatch
            action.callback();
        }
    }

    /**
     * Update during firing phase
     */
    updateFiring(dt) {
        // Power bar charging
        if (this.inputManager.isCharging) {
            this.weaponManager.updatePower(dt);
        }
    }

    /**
     * Update turn timer countdown
     */
    updateTurnTimer(dt) {
        const prevTimer = this.turnTimer;
        this.turnManager.updateTurnTimer(dt);

        // Timer warning sound (last 5 seconds, once per second)
        if (this.turnTimer <= 5 && this.turnTimer > 0 && !this.isPractice) {
            const prevSec = Math.ceil(prevTimer);
            const currSec = Math.ceil(this.turnTimer);
            if (prevSec !== currSec) {
                this.audioManager.playTimerTick();
            }
        }
    }

    /**
     * Clean up any in-progress input state (charging, blowtorch) when a turn
     * is force-ended, so the power bar doesn't stay stuck on screen
     */
    cleanupTurnInputState() {
        // Cancel power charging / locked aim
        this.inputManager.isCharging = false;
        this.inputManager.lockedPower = null;
        this.weaponManager.isCharging = false;
        this.weaponManager.power = 0;

        // Clear blowtorch state
        const koala = this.getCurrentKoala();
        if (koala) {
            koala.blowtorchActive = false;
            koala.blowtorchDigging = false;
        }

        // Let go of the ninja rope (turn ended mid-swing)
        if (this.ropeState) {
            this.clearRope();
        }

        // Hide power bar
        if (this.dom.elements.powerBarContainer) {
            this.dom.elements.powerBarContainer.classList.add('hidden');
            this.dom.elements.powerBarContainer.classList.remove('locked');
        }
        this.dom.setPowerFill(0);
    }

    /**
     * Start retreat phase after firing
     */
    startRetreat() {
        this.turnManager.startRetreat();
        this.shotgunShotsRemaining = 0; // Clear multi-shot state

        // Show retreat indicator
        const turnIndicator = this.dom.elements.turnIndicator;
        if (turnIndicator) {
            turnIndicator.innerHTML = '<span class="retreat-label">RETREAT!</span>';
        }
    }

    /**
     * Update during retreat phase
     */
    updateRetreat(dt) {
        this.turnManager.updateRetreat(dt);

        // Allow walking during retreat
        const koala = this.getCurrentKoala();
        if (koala) {
            this.inputManager.updateAiming(koala, dt);
        }

        // Check if retreat ended
        if (this.phase !== 'retreat') {
            // Restore turn indicator (will be updated properly on next turn)
            const turnIndicator = this.dom.elements.turnIndicator;
            if (turnIndicator) {
                turnIndicator.innerHTML = '<span id="current-team">...</span>\'s Turn';
            }
        }
    }

    // Turn flow proxy methods
    processDamage() { this.turnManager.processDamage(); }
    applyFallDamage() { this.turnManager.applyFallDamage(); }
    startTurn() { this.turnManager.startTurn(); }
    selectNextKoala() { this.turnManager.selectNextKoala(); }
    nextTeam() { this.turnManager.nextTeam(); }
    endTurn() { this.turnManager.endTurn(); }
    nextTurn() { this.turnManager.nextTurn(); }

    /**
     * Damage multiplier: scheme-wide setting × the current team's crate buffs
     */
    getDamageMultiplier() {
        const buffMult = this.getCurrentTeam()?.buffs?.doubleDamage ? 2 : 1;
        return buffMult * this.scheme.damageMultiplier;
    }

    /**
     * Scheme weapon delays: a weapon with delay N unlocks on round N+1
     * (WA-style).
     */
    isWeaponAvailable(weapon) {
        if (!weapon) return false;
        const delay = weapon.delay || 0;
        return delay <= 0 || this.turnManager.roundNumber > delay;
    }

    /**
     * Rounds left before a delayed weapon unlocks (0 when usable).
     */
    weaponDelayRemaining(weapon) {
        if (!weapon || this.isWeaponAvailable(weapon)) return 0;
        return weapon.delay - this.turnManager.roundNumber + 1;
    }

    /**
     * Randomize wind (from the shared seeded stream)
     */
    randomizeWind() {
        // Always draw the roll (even at 0 wind strength) so the shared RNG
        // stream advances identically no matter the scheme.
        const rand = this.seededRandom ? this.seededRandom() : Math.random();
        this.wind = (rand - 0.5) * 2 * this.scheme.windStrength; // -1..1 at 100%
        this.updateWindDisplay();
    }

    /**
     * Find nearest koala within range (optimized with spatial grid)
     */
    findNearbyKoala(x, y, radius) {
        if (!this.spatialGrid) {
            // Fallback to old method if no spatial grid
            let nearest = null;
            let minDist = radius;
            for (const team of this.teams) {
                for (const koala of team.koalas) {
                    if (!koala.isAlive) continue;
                    const dist = Math.hypot(koala.x - x, koala.y - y);
                    if (dist < minDist) {
                        minDist = dist;
                        nearest = koala;
                    }
                }
            }
            return nearest;
        }

        // Spatial grid lookup (koalas only), no per-call allocations
        let nearest = null;
        let minDist = radius;
        this.spatialGrid.forEachInRadius(x, y, radius, (entity, dist) => {
            if (entity.isAlive && dist < minDist) {
                minDist = dist;
                nearest = entity;
            }
        });

        return nearest;
    }

    /**
     * Get current koala
     */
    getCurrentKoala() {
        const team = this.teams[this.currentTeamIndex];
        return team ? team.koalas[this.currentKoalaIndex] : null;
    }

    /**
     * Get current team
     */
    getCurrentTeam() {
        return this.teams[this.currentTeamIndex];
    }

    /**
     * End the game. Decided inside the simulation, so online it happens on
     * the same frame, with the same winner, on every client.
     */
    endGame(winningTeam) {
        if (this.isGameOver) return;
        this.isGameOver = true;
        this.phase = 'gameOver';

        // Play end game sound (the winners cheer in their own voice pack)
        const lost = this.localSideLost(winningTeam);
        if (winningTeam && !lost) {
            this.audioManager.voicePack = winningTeam.style?.voice;
            this.audioManager.playVictory();
        } else {
            this.audioManager.playDefeat();
        }

        // Winner display: a lone squad wins under its own name; allied squads
        // (same colour) win together as "<Colour> Team".
        let winnerDisplay = null;
        if (winningTeam) {
            const allies = this.teams.filter(t => t.alliance === winningTeam.alliance);
            winnerDisplay = allies.length > 1
                ? {
                    name: `${TEAM_COLOR_LABELS[winningTeam.alliance] || winningTeam.alliance} Team (${allies.map(t => t.name).join(' & ')})`,
                    color: winningTeam.color,
                    alliance: winningTeam.alliance
                }
                : { name: winningTeam.name, color: winningTeam.color, alliance: winningTeam.alliance };
        }

        const result = {
            winner: winnerDisplay,
            lost,
            stats: this.calculateStats()
        };

        // WA-style victory dance: the winners celebrate for a few seconds
        // before the results screen (skipped headless or in a hidden tab,
        // where nothing would draw it)
        if (winningTeam && !this.options.headless && !document.hidden) {
            this.victoryDance = { alliance: winningTeam.alliance, time: 0, duration: 3.2, result };
            // Safety net in case the render loop stalls (tab hidden mid-dance)
            this.victoryDanceTimeout = setTimeout(() => this.finishVictoryDance(), 4500);
            return;
        }
        this.emit('gameOver', result);
    }

    /** Per-frame victory dance: confetti, camera on the winners. */
    updateVictoryDance(dt) {
        const dance = this.victoryDance;
        dance.time += dt;

        const winners = this.teams
            .filter(t => t.alliance === dance.alliance)
            .flatMap(t => t.koalas.filter(k => k.isAlive));
        if (winners.length > 0) {
            const cx = winners.reduce((s, k) => s + k.x, 0) / winners.length;
            const cy = winners.reduce((s, k) => s + k.y, 0) / winners.length;
            this.centerCameraOn(cx, cy - 30);
            this.camera.x += (this.camera.targetX - this.camera.x) * Math.min(1, 4 * dt);
            this.camera.y += (this.camera.targetY - this.camera.y) * Math.min(1, 4 * dt);

            if (Math.random() < 0.6) {
                const k = winners[Math.floor(Math.random() * winners.length)];
                this.addParticle({
                    type: 'spark',
                    x: k.x + (Math.random() - 0.5) * 60,
                    y: k.y - 70 - Math.random() * 40,
                    vx: (Math.random() - 0.5) * 120,
                    vy: -60 - Math.random() * 80,
                    color: ['#f1c40f', '#e74c3c', '#2ecc71', '#3498db', '#ffffff'][Math.floor(Math.random() * 5)],
                    size: 2 + Math.random() * 3,
                    lifetime: 1.4,
                    time: 0
                });
            }
        }
        this.updateParticles(dt);
        this.weather.update(dt);

        if (dance.time >= dance.duration) this.finishVictoryDance();
    }

    finishVictoryDance() {
        const dance = this.victoryDance;
        if (!dance) return;
        clearTimeout(this.victoryDanceTimeout);
        this.victoryDance = null;
        this.emit('gameOver', dance.result);
    }

    /**
     * Number of distinct alliances still standing. The match is over when
     * this drops to 1 (or 0 — mutual destruction).
     */
    countAliveAlliances(aliveTeams = this.teams.filter(t => t.isAlive())) {
        return new Set(aliveTeams.map(t => t.alliance || t.color)).size;
    }

    /**
     * Alliance colour of the local player's squad (null in local games)
     */
    getMyAlliance() {
        if (!this.net) return null;
        for (let i = 0; i < this.teams.length; i++) {
            if (this.net.isMyTeam(i)) {
                return this.teams[i].alliance;
            }
        }
        return null;
    }

    /**
     * Kill an entire team (player left and never came back, or surrendered).
     */
    forfeitTeam(teamIndex) {
        const team = this.teams[teamIndex];
        if (!team) return;
        log.debug(`🏳️ ${team.name} forfeits`);
        for (const koala of team.koalas) {
            if (koala.isAlive) {
                // A forfeit is nobody's kill
                koala.lastHitBy = null;
                koala.health = 0;
                koala.die();
                this.createDeathEffect(koala);
            }
        }
        this.updateTeamHealth();
    }

    /**
     * Calculate end-game stats
     */
    calculateStats() {
        let totalDamage = 0;
        let totalKills = 0;

        for (const team of this.teams) {
            for (const koala of team.koalas) {
                totalDamage += koala.damageDealt || 0;
                if (!koala.isAlive) totalKills++;
            }
        }

        return { totalDamage, totalKills, ...(this.stats ? this.stats.summary() : {}) };
    }

    /**
     * Render the game
     */
    render() {
        this.interpolator?.apply(this, this.renderAlpha);
        try {
            this.renderer.render();
        } finally {
            this.interpolator?.restore();
        }
    }

    /**
     * Handle window resize
     */
    handleResize() {
        this.canvas.width = window.innerWidth;
        this.canvas.height = window.innerHeight;
        if (this.inputManager) this.inputManager.canvasRect = null;
    }

    /**
     * Reset game for rematch
     * Re-runs the same initialization path as start() so custom maps,
     * countdown, loot state etc. all behave like a fresh game.
     */
    reset() {
        log.debug('Resetting game...');

        // Stop current game loop
        if (this.animationId) {
            cancelAnimationFrame(this.animationId);
            this.animationId = null;
        }

        // Clear all transient state
        this.clearSuddenDeathBanner?.();
        clearTimeout(this.victoryDanceTimeout);
        this.victoryDance = null;
        this.teams = [];
        this.projectiles = [];
        this.projectilePool = [];
        this.particles = [];
        this.delayedActions = []; // Stale callbacks from the old game must not fire
        this.followingProjectile = null;
        this.currentTeamIndex = 0;
        this.currentKoalaIndex = 0;
        this.isGameOver = false;
        this.isPaused = false;
        this.replayEnded = false;
        this.fixedAccumulator = 0;
        if (this.renderer) this.renderer.renderWaterY = null; // rematch: no glide from the old level
        this.homingTarget = null;
        this.turnManager.reset();
        this.phase = 'waiting';
        this.turnTimer = this.turnTime;
        this.shotgunShotsRemaining = 0;
        this.firePatches = [];
        this.oilDrums = [];
        this.graves = [];
        this.deathCamTimer = 0;
        this.kamikazeState = null;
        this.ropeState = null;
        this.ropeAmmoTurn = undefined;
        this.lootManager.reset();
        this.spatialGrid.clear();

        // Reset weapon manager and input state
        this.weaponManager.reset();
        this.inputManager.resetSimInput();
        this.cleanupTurnInputState();

        // start() regenerates terrain (or reloads the custom map), creates
        // teams, randomizes wind, runs the countdown and restarts the loop
        this.start();

        log.debug('Game reset complete!');
    }

    /**
     * Destroy game instance
     */
    destroy() {
        if (this.animationId) {
            cancelAnimationFrame(this.animationId);
            this.animationId = null;
        }

        this.isGameOver = true; // Stops any in-flight gameLoop callback
        this.destroyed = true;  // ...and any start() still awaiting a map

        // Stop music - each Game owns an AudioManager, so a leftover instance
        // would keep playing on top of the next game's music
        this.audioManager.stopMusic();

        // Stop background timer
        this.stopFallbackTimer();

        this.net?.destroy();
        this.interpolator?.reset();
        this.inputManager.destroy();
        this.instantReplay?.destroy();
        this.terrain.releaseDisplayCanvas();
        this.clearSuddenDeathBanner?.();
        clearTimeout(this.victoryDanceTimeout);
        this.victoryDance = null;
    }
}

// Subsystems live in js/engine/game/ as plain method bags; installing them
// on the prototype keeps every call site (game.fireWeapon, game.updateRope,
// renderer/AI/network access to game state) exactly as it was.
Object.assign(Game.prototype,
    SpawnSystem,
    ProjectileSystem,
    Effects,
    DeathSystem,
    HazardSystem,
    RopeSystem,
    ToolWeapons,
    Firing,
    CameraSystem,
    HUD,
    Control
);
