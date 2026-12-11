/**
 * Projectile - Flying weapon object
 */

export class Projectile {
    constructor(options) {
        this.reset(options);
    }

    /**
     * (Re)initialise EVERY field. Pooled projectiles go through here too, so
     * nothing from a previous life (pellet range, homing target, walker
     * state, stats origin...) can leak into the next one.
     */
    reset(options) {
        this.x = options.x;
        this.y = options.y;
        this.vx = options.vx ?? 0;
        this.vy = options.vy ?? 0;

        this.type = options.type;
        this.weapon = options.weapon;

        this.rotation = options.rotation ?? Math.atan2(this.vy, this.vx);
        // Use ?? so an explicit gravityMultiplier of 0 is respected (shotgun pellets, rope)
        this.gravityMultiplier = options.gravityMultiplier ?? 1;
        this.affectedByWind = options.affectedByWind !== false;

        // Bouncing
        this.bounces = options.bounces || false;
        this.bounciness = options.bounciness || 0.5;
        this.bounceCount = 0;
        this.maxBounces = 3;

        // Timer behavior (null = no fuse; undefined would pass `!== null` checks)
        this.timer = options.timer ?? null;
        this.timerStartsOnThrow = options.timerStartsOnThrow || false;
        this.timerStarted = this.timerStartsOnThrow; // Start immediately if flagged
        this.timeOnGround = 0;

        // Size for collision
        this.radius = 5;

        // Proximity detection (for mines)
        this.triggeredByProximity = options.triggeredByProximity || false;
        this.isTriggered = false;
        this.triggerTimer = 0;
        // ?? not ||: a scheme-configured "Instant" fuse of 0 must survive
        this.triggerDelay = options.triggerDelay ?? options.weapon?.triggerDelay ?? 3.0;

        // Dud state (for mines)
        this.isDud = options.isDud ?? false;
        this.dudActivated = false;

        // Explodes on settle (for holy hand grenade)
        this.explodesOnSettle = options.weapon?.explodesOnSettle || false;
        this.settleVelocityThreshold = options.weapon?.settleVelocityThreshold || 100;
        this.settleTime = 0; // Time spent below threshold
        this.settleRequiredTime = 0.3; // Must be slow for 0.3 seconds
        this.hasTouchedTerrain = false; // Settle check only counts after first bounce

        // Lifecycle
        this.stationary = false;
        this.destroyed = false;
        this.shooter = null;

        // Gun pellets
        this.isPellet = false;
        this.maxRange = 0;
        this.startX = this.x;
        this.startY = this.y;

        // Walkers (sheep) and homing
        this.isWalker = options.weapon?.isWalker || false;
        this.walkDir = 0;
        this.walkSpeed = 0;
        this.homingTarget = null;
        this.homingDelay = 0;
        this.homingFuel = 0;

        // Effects / stats
        this.effectSeed = options.effectSeed ?? 0;
        this._effectRand = null;
        this.trailAccum = 0;
        this.statOrigin = null;
        this._pooled = false;
        return this;
    }

    /** Drop references a pooled projectile shouldn't keep alive. */
    release() {
        this.destroyed = true;
        this.shooter = null;
        this.homingTarget = null;
        this.statOrigin = null;
        this._effectRand = null;
        this._pooled = true;
    }

    /**
     * Called when projectile first hits terrain - starts the timer
     */
    onTerrainHit() {
        this.hasTouchedTerrain = true;
        if (!this.timerStarted && this.timer !== null) {
            this.timerStarted = true;
            this.timeOnGround = 0;
        }
    }

    /**
     * Update projectile
     */
    update(dt, wind) {
        // Handle settle-based explosion (Holy Hand Grenade)
        // Only after touching terrain - otherwise a slow apex on a vertical
        // throw would falsely trigger a mid-air explosion
        if (this.explodesOnSettle && (this.hasTouchedTerrain || this.stationary)) {
            const speed = Math.hypot(this.vx, this.vy);
            if (speed < this.settleVelocityThreshold) {
                this.settleTime += dt;
                if (this.settleTime >= this.settleRequiredTime) {
                    return true; // Settled - BOOM!
                }
            } else {
                // Reset if moving too fast
                this.settleTime = 0;
            }
        }

        // Handle proximity-triggered mines
        if (this.triggeredByProximity && this.stationary) {
            if (this.isTriggered) {
                // Check if it's a dud
                if (this.isDud) {
                    // Dud doesn't explode, just returns special state
                    if (!this.dudActivated) {
                        this.dudActivated = true;
                        // Clear triggered state so the dud no longer blocks
                        // the projectile-phase -> retreat transition
                        this.isTriggered = false;
                        return 'dud'; // Signal for dud effect
                    }
                    return false; // Dud stays there
                }

                this.triggerTimer += dt;
                if (this.triggerTimer >= this.triggerDelay) {
                    return true; // BOOM
                }
            }
        }

        // Check timer (starts on throw or on terrain hit)
        if (this.timer !== null && this.timerStarted) {
            this.timeOnGround += dt;
            if (this.timeOnGround >= this.timer) {
                // Timer expired - will explode
                return true; // Signal to explode
            }
        }

        // Physics is handled by Physics.js
        // Just update rotation
        if (!this.stationary) {
            this.rotation = Math.atan2(this.vy, this.vx);
        }

        return false;
    }

    /**
     * Handle bounce off terrain
     */
    bounce(normalX, normalY) {
        if (!this.bounces) return false;
        if (this.bounceCount >= this.maxBounces) return false;

        // Reflect velocity (only when moving INTO the surface)
        const dot = this.vx * normalX + this.vy * normalY;
        if (dot >= 0) return true;
        this.vx = (this.vx - 2 * dot * normalX) * this.bounciness;
        this.vy = (this.vy - 2 * dot * normalY) * this.bounciness;

        this.bounceCount++;

        // Stop if moving too slowly
        const speed = Math.hypot(this.vx, this.vy);
        return speed > 20;
    }

    /**
     * Check if projectile hit a koala
     */
    checkKoalaHit(koala) {
        const dist = Math.hypot(this.x - koala.x, this.y - koala.y);
        return dist < this.radius + 15; // Koala radius ~15
    }
}
