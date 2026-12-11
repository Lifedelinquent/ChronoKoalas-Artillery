/**
 * WeatherSystem - Wind-driven atmospheric particles (WA-style ambience).
 *
 * Each terrain theme gets its own weather: rain over the grasslands, snow on
 * the tundra, drifting ash over volcanic maps and blowing dust in the desert.
 * Everything here is purely cosmetic and LOCAL-ONLY: it deliberately uses
 * Math.random() (never the seeded/synced RNG) so multiplayer stays in sync.
 * The weather *type* still matches between clients because it derives from
 * the terrain theme, which comes from the shared map seed.
 */

const WEATHER_BY_THEME = {
    grassland: 'rain',
    tundra: 'snow',
    volcanic: 'ash',
    desert: 'dust'
};

const PARTICLE_COUNTS = {
    rain: 200,
    snow: 150,
    ash: 90,
    dust: 70
};

// Alpha buckets: particles with similar alpha share one path and one fill
const BUCKETS = 4;

export class WeatherSystem {
    constructor(game) {
        this.game = game;
        this.type = 'none';
        this.particles = [];
        this.ripples = []; // Rain splash rings on the water surface
        this.time = 0;
        this._themeId = undefined;
        this._view = { left: 0, right: 0, top: 0, bottom: 0, width: 0 };
        this._paths = null;
    }

    /**
     * Re-read the terrain theme and rebuild the particle pool if it changed.
     * Called every update so restarts / map regeneration are picked up
     * automatically without any explicit reset hook.
     */
    syncTheme() {
        const themeId = this.game.terrain.theme?.id ?? null;
        if (themeId === this._themeId) return;
        this._themeId = themeId;
        this.type = WEATHER_BY_THEME[themeId] || 'none';
        this.particles = [];
        this.ripples = [];

        const count = PARTICLE_COUNTS[this.type] || 0;
        for (let i = 0; i < count; i++) {
            this.particles.push(this.spawnParticle(true));
        }
    }

    /** Visible world-space rect (camera view + margin) that weather lives in (reused object) */
    getViewBounds() {
        const cam = this.game.camera;
        const margin = 150;
        const w = this.game.canvas.width / cam.zoom;
        const h = this.game.canvas.height / cam.zoom;
        const v = this._view;
        v.left = cam.x - margin;
        v.right = cam.x + w + margin;
        v.top = cam.y - margin;
        v.bottom = cam.y + h + margin;
        v.width = w + margin * 2;
        return v;
    }

    /**
     * (Re)initialise one particle, in place when one is passed. On initial
     * fill (anywhere=true) scatter through the whole view; on respawn, enter
     * from the top / upwind edge so particles keep streaming across the screen.
     */
    spawnParticle(anywhere, p = {}) {
        const v = this.getViewBounds();
        const r = Math.random;
        const wind = this.game.wind || 0;
        p.x = v.left + r() * v.width;
        p.y = anywhere ? v.top + r() * (v.bottom - v.top) : v.top;
        p.phase = r() * Math.PI * 2;
        p.size = 1;
        p.vy = 0;
        p.vx = 0;
        p.ember = false;

        switch (this.type) {
            case 'rain':
                p.vy = 500 + r() * 250;
                p.size = 1 + r();
                p.vx = wind * 380; // set now: a fresh streak is drawn before its first update
                break;
            case 'snow':
                p.vy = 35 + r() * 45;
                p.size = 1.5 + r() * 2;
                p.vx = wind * 140;
                break;
            case 'ash':
                // Ash floats: some flakes rise on thermals, some sink
                p.vy = -15 + r() * 40;
                p.size = 1.5 + r() * 2;
                p.ember = r() < 0.25; // A few glowing embers among the grey
                p.vx = wind * 110;
                if (anywhere === false) {
                    // Respawned ash enters from a random vertical position on
                    // the upwind side rather than the top (it drifts sideways)
                    p.y = v.top + r() * (v.bottom - v.top);
                    p.x = wind >= 0 ? v.left : v.right;
                }
                break;
            case 'dust':
                p.vy = -5 + r() * 20;
                p.size = 1 + r() * 1.5;
                p.vx = wind * 260;
                if (anywhere === false) {
                    p.y = v.top + r() * (v.bottom - v.top);
                    p.x = wind >= 0 ? v.left : v.right;
                }
                break;
        }
        return p;
    }

    update(dt) {
        this.syncTheme();
        if (this.type === 'none') return;

        this.time += dt;
        const wind = this.game.wind;
        const v = this.getViewBounds();
        const waterY = this.game.waterLevel;
        const terrain = this.game.terrain;

        for (let i = 0; i < this.particles.length; i++) {
            const p = this.particles[i];

            switch (this.type) {
                case 'rain':
                    // Rain streaks slant hard with the wind (WA-style)
                    p.vx = wind * 380;
                    break;
                case 'snow':
                    // Lazy sway + wind drift
                    p.vx = wind * 140 + Math.sin(this.time * 1.5 + p.phase) * 18;
                    break;
                case 'ash':
                    // Swirling drift, mostly sideways with the gale
                    p.vx = wind * 110 + Math.sin(this.time * 0.8 + p.phase) * 25;
                    p.vy += Math.cos(this.time * 0.6 + p.phase) * 12 * dt;
                    break;
                case 'dust':
                    // Near-horizontal wisps racing with the wind
                    p.vx = wind * 260 + Math.sin(this.time * 2 + p.phase) * 30;
                    break;
            }

            p.x += p.vx * dt;
            p.y += p.vy * dt;

            let dead = false;

            // Hit the water: rain kicks up a little ripple ring
            if (p.y >= waterY) {
                if (this.type === 'rain' && this.ripples.length < 40 &&
                    p.x > v.left && p.x < v.right) {
                    this.ripples.push({ x: p.x, time: 0, lifetime: 0.5 });
                }
                dead = true;
            }
            // Falling precipitation dies on terrain contact
            else if ((this.type === 'rain' || this.type === 'snow') &&
                p.y > 0 && terrain.checkCollision(p.x, p.y)) {
                dead = true;
            }
            // Left the view
            else if (p.x < v.left - 50 || p.x > v.right + 50 ||
                p.y < v.top - 100 || p.y > v.bottom) {
                dead = true;
            }

            if (dead) this.spawnParticle(false, p); // reuse the object
        }

        // Age out splash ripples (swap-and-pop)
        const rip = this.ripples;
        for (let i = rip.length - 1; i >= 0; i--) {
            rip[i].time += dt;
            if (rip[i].time >= rip[i].lifetime) {
                const last = rip.pop();
                if (i < rip.length) rip[i] = last;
            }
        }
    }

    /** BUCKETS fresh Path2D objects (cheap; one fill/stroke per bucket). */
    newPaths() {
        const paths = [];
        for (let i = 0; i < BUCKETS; i++) paths.push(new Path2D());
        return paths;
    }

    /** Bucket index for an alpha in [lo, hi]. */
    bucket(alpha, lo, hi) {
        const t = (alpha - lo) / (hi - lo || 1);
        return Math.max(0, Math.min(BUCKETS - 1, Math.floor(t * BUCKETS)));
    }

    /** Alpha that a bucket stands for (its middle). */
    bucketAlpha(i, lo, hi) {
        return lo + (hi - lo) * (i + 0.5) / BUCKETS;
    }

    /** Draw in world space (called inside the camera transform) */
    render(ctx) {
        if (this.type === 'none') return;
        const wind = this.game.wind;
        const TAU = Math.PI * 2;

        ctx.save();

        switch (this.type) {
            case 'rain': {
                ctx.strokeStyle = 'rgba(170, 200, 235, 0.45)';
                ctx.lineWidth = 1.2;
                ctx.beginPath();
                for (const p of this.particles) {
                    // Streak along the velocity vector
                    const len = 0.028;
                    ctx.moveTo(p.x, p.y);
                    ctx.lineTo(p.x - p.vx * len, p.y - p.vy * len);
                }
                ctx.stroke();
                break;
            }
            case 'snow': {
                // Twinkle alpha 0.5..1, drawn in a few alpha buckets
                const paths = this.newPaths();
                for (const p of this.particles) {
                    const a = 0.75 + Math.sin(this.time * 2 + p.phase) * 0.25;
                    const path = paths[this.bucket(a, 0.5, 1)];
                    path.moveTo(p.x + p.size, p.y);
                    path.arc(p.x, p.y, p.size, 0, TAU);
                }
                ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
                for (let i = 0; i < BUCKETS; i++) {
                    ctx.globalAlpha = this.bucketAlpha(i, 0.5, 1);
                    ctx.fill(paths[i]);
                }
                break;
            }
            case 'ash': {
                // Grey flakes: one path, one fill. Embers: alpha buckets.
                const grey = new Path2D();
                const embers = this.newPaths();
                for (const p of this.particles) {
                    if (p.ember) {
                        const a = Math.max(0.15, 0.55 + Math.sin(this.time * 8 + p.phase) * 0.35);
                        const path = embers[this.bucket(a, 0.15, 0.9)];
                        path.moveTo(p.x + p.size, p.y);
                        path.arc(p.x, p.y, p.size, 0, TAU);
                    } else {
                        grey.moveTo(p.x + p.size, p.y);
                        grey.arc(p.x, p.y, p.size, 0, TAU);
                    }
                }
                ctx.globalAlpha = 0.5;
                ctx.fillStyle = '#9a9a9a';
                ctx.fill(grey);
                ctx.fillStyle = '#ff8c42';
                for (let i = 0; i < BUCKETS; i++) {
                    ctx.globalAlpha = this.bucketAlpha(i, 0.15, 0.9);
                    ctx.fill(embers[i]);
                }
                break;
            }
            case 'dust': {
                const paths = this.newPaths();
                const stretch = 2 + Math.abs(wind) * 3;
                for (const p of this.particles) {
                    const a = 0.25 + Math.sin(this.time * 3 + p.phase) * 0.15 + 0.15;
                    const path = paths[this.bucket(a, 0.25, 0.55)];
                    // Stretched along the wind for a wispy look
                    path.moveTo(p.x + p.size * stretch, p.y);
                    path.ellipse(p.x, p.y, p.size * stretch, p.size, 0, 0, TAU);
                }
                ctx.fillStyle = 'rgba(230, 200, 140, 0.4)';
                for (let i = 0; i < BUCKETS; i++) {
                    ctx.globalAlpha = this.bucketAlpha(i, 0.25, 0.55);
                    ctx.fill(paths[i]);
                }
                break;
            }
        }

        // Rain ripples ride on the water surface
        if (this.ripples.length > 0) {
            const waterY = this.game.renderer.renderWaterY ?? this.game.waterLevel;
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
            ctx.lineWidth = 1;
            const paths = this.newPaths();
            for (const rp of this.ripples) {
                const progress = rp.time / rp.lifetime;
                const rx = 2 + progress * 10;
                const path = paths[this.bucket((1 - progress) * 0.5, 0, 0.5)];
                path.moveTo(rp.x + rx, waterY);
                path.ellipse(rp.x, waterY, rx, rx * 0.3, 0, 0, TAU);
            }
            for (let i = 0; i < BUCKETS; i++) {
                ctx.globalAlpha = this.bucketAlpha(i, 0, 0.5);
                ctx.stroke(paths[i]);
            }
        }

        ctx.restore();
    }
}
