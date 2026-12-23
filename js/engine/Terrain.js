/**
 * Terrain System - Worms-style destructible terrain
 * Uses pixel-based collision mask for destruction
 */

import { imageHasAir, deriveTerrainFromOpaqueImage } from '../utils/TerrainMask.js';
import { log } from '../utils/Logger.js';
import { FNV_OFFSET, hashInt, hashNumber } from '../utils/Hash.js';

// More pending edits than this and the whole picture is copied instead
const MAX_DIRTY_RECTS = 48;

export class Terrain {
    // A crater's hole is this fraction of its (enlarged) blast radius; the
    // band outside it survives as the charred rim
    static HOLE_FRACTION = 0.875;

    constructor(width, height) {
        this.width = width;
        this.height = height;

        // Terrain data - true = solid, false = air
        this.data = null;

        // Seeded random function for multiplayer sync
        // If not set, falls back to this.random()
        this._seededRandom = null;

        // Visual canvas for terrain. KEEP willReadFrequently: the initial
        // collision mask is read back from this canvas after generation, and
        // only the CPU rasteriser gives the same anti-aliased edges on every
        // machine (GPU backing can differ per GPU/driver, and a different
        // mask on two clients is a desync before the first shot). It is not
        // drawn directly: see getDisplayCanvas.
        this.canvas = document.createElement('canvas');
        this.canvas.width = width;
        this.canvas.height = height;
        this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

        // What the renderer blits: a GPU-side copy, patched where edits land
        this.displayCanvas = null;
        this.dirtyAll = true;
        this.dirtyRects = [];

        // Collision mask, one byte per pixel (255 = solid, 0 = air)
        this.mask = null;

        // Terrain colors (legacy defaults; generated maps use this.theme)
        this.grassColor = '#4a7c23';
        this.dirtColor = '#8B4513';
        this.dirtDarkColor = '#654321';
        this.skyColor = '#87CEEB';

        // Visual theme chosen by generate(). Null for custom/editor maps —
        // the renderer falls back to its default sky.
        this.theme = null;

        // Collision-mask fingerprint for multiplayer checksums. baseHash is
        // the hash of the mask as it was loaded/generated; opHash is a
        // running hash of every edit (crater, girder) applied since. Two
        // clients with equal base masks and equal edit sequences have equal
        // masks, so comparing these numbers is as good as comparing every
        // pixel — and costs nothing per turn.
        this.baseHash = 0;
        this.opHash = FNV_OFFSET;
        this.opCount = 0;
        this._maskValid = false;
    }

    /**
     * Set a seeded random function for multiplayer sync
     */
    setSeededRandom(seededRandom) {
        this._seededRandom = seededRandom;
    }

    /**
     * Get a random number (uses seeded random if available)
     */
    random() {
        return this._seededRandom ? this._seededRandom() : Math.random();
    }

    /**
     * Generate a fresh random battlefield.
     *
     * Every draw goes through this.random() (the shared seeded RNG in
     * multiplayer), so both clients build a pixel-identical map from the
     * match seed.
     */
    generate() {
        // The previous match's mask (rematch) is stale until we finish
        this._maskValid = false;
        this.theme = this.pickTheme();
        const layout = this.pickLayout();
        log.debug(`🗺️ Generating map: theme=${this.theme.id}, layout=${layout}`);

        this.ctx.clearRect(0, 0, this.width, this.height);

        // 1. Sculpt the landmass silhouette
        const heightMap = this.buildHeightMap(layout);
        this.paintLandmass(heightMap);
        this.addStrataBands();
        this.addBuriedRocks();

        // 2. Carve winding caves and surface scoops, then hang islands in the sky
        this.carveCaves(heightMap);
        this.addFloatingIslands(heightMap);

        // 3. Destructible scenery, painted into the terrain
        this.addMapObjects();

        // 4. Polish: grain, depth shading, then the surface coat + dark
        //    outline that gives every edge a clean cartoon rim
        this.addTerrainTexture();
        this.applyDepthShading();
        this.applySurfaceCoating();
        this.addSurfaceDecor();

        this.updateCollisionMask();
    }

    /**
     * Visual themes. Each is a complete palette: sky gradient stops, soil
     * strata (top -> bottom), the surface coat (grass/sand/snow/crust), the
     * outline rim, buried rocks, decoration accents and vegetation style.
     */
    pickTheme() {
        const themes = [
            {
                id: 'grassland',
                sky: ['#173d63', '#2a5c8f', '#7ec8e3', '#dff3f7'],
                cloud: 'rgba(255, 255, 255, 0.8)',
                strata: ['#9a6a35', '#7f5128', '#633d1e', '#452a15'],
                deepShade: 'rgba(20, 10, 4, 0.5)',
                surface: '#4f9e2b',
                surfaceTop: '#7cc94e',
                surfaceDepth: 7,
                outline: '#2b1a0c',
                rock: ['#8a8a8a', '#6f6f6f'],
                accents: ['#e74c3c', '#f1c40f', '#ecf0f1'],
                decorStyle: 'flowers',
                treeStyle: 'gum',
                canopy: ['#2f6b2a', '#3e8a35', '#57a344'],
                trunk: '#5a4030'
            },
            {
                id: 'desert',
                sky: ['#2c1e4a', '#8e3b60', '#e8804f', '#f7d488'],
                cloud: 'rgba(255, 240, 220, 0.55)',
                strata: ['#d9a45f', '#c08744', '#9c6b33', '#7a5126'],
                deepShade: 'rgba(60, 25, 5, 0.45)',
                surface: '#e8c479',
                surfaceTop: '#f6dfa0',
                surfaceDepth: 6,
                outline: '#4a2c12',
                rock: ['#b08d62', '#8d6f4a'],
                accents: ['#c98f4a', '#a5713a', '#e0b070'],
                decorStyle: 'pebbles',
                treeStyle: 'cactus',
                canopy: ['#2e8b57', '#3cb371', '#57c785'],
                trunk: '#7c5a3a'
            },
            {
                id: 'tundra',
                sky: ['#0b1e3d', '#20456e', '#6fa3c8', '#d8ecf5'],
                cloud: 'rgba(255, 255, 255, 0.65)',
                strata: ['#7d8a99', '#5f6c7b', '#47525f', '#333c47'],
                deepShade: 'rgba(8, 12, 22, 0.5)',
                surface: '#dfeef7',
                surfaceTop: '#ffffff',
                surfaceDepth: 8,
                outline: '#1f2733',
                rock: ['#9fb2c4', '#7b8ea0'],
                accents: ['#9fdcef', '#cfe8ff', '#7fc4e8'],
                decorStyle: 'crystals',
                treeStyle: 'pine',
                canopy: ['#1e4d3b', '#2a6b50', '#357f61'],
                trunk: '#4a3527'
            },
            {
                id: 'volcanic',
                sky: ['#1a090d', '#451114', '#8c2f1b', '#e07b39'],
                cloud: 'rgba(90, 70, 70, 0.5)',
                strata: ['#5a4a44', '#463833', '#332824', '#221a17'],
                deepShade: 'rgba(0, 0, 0, 0.5)',
                surface: '#6d6660',
                surfaceTop: '#8a817a',
                surfaceDepth: 6,
                outline: '#120c0a',
                rock: ['#54483f', '#3c332d'],
                accents: ['#ff6b35', '#ffa62b', '#ff8c42'],
                decorStyle: 'embers',
                treeStyle: 'dead',
                canopy: ['#3a2e26'],
                trunk: '#33241c'
            }
        ];
        return themes[Math.floor(this.random() * themes.length)];
    }

    /**
     * Landmass archetypes: gentle rolling hills, dramatic highlands with
     * peaks and passes, or an archipelago of separate masses with water gaps.
     */
    pickLayout() {
        const roll = this.random();
        if (roll < 0.4) return 'rolling';
        if (roll < 0.7) return 'highlands';
        return 'archipelago';
    }

    /**
     * 1D value noise: seeded random control points with smoothstep
     * interpolation. Returns a function of x.
     */
    makeValueNoise(wavelength, amplitude) {
        const count = Math.ceil(this.width / wavelength) + 3;
        const values = [];
        for (let i = 0; i < count; i++) values.push(this.random() * 2 - 1);
        return (x) => {
            const fx = x / wavelength;
            const i = Math.floor(fx);
            const t = fx - i;
            const s = t * t * (3 - 2 * t);
            return (values[i] * (1 - s) + values[i + 1] * s) * amplitude;
        };
    }

    /**
     * Build the surface heightmap from layered value noise. Archipelago
     * layouts pinch the land into 2-3 masses that sink below the water line
     * between them.
     */
    buildHeightMap(layout) {
        const w = this.width;
        const scale = layout === 'highlands' ? 1.35 : layout === 'rolling' ? 0.8 : 1.0;
        const octaves = [
            this.makeValueNoise(w / 3.2, 190 * scale),
            this.makeValueNoise(w / 8, 85 * scale),
            this.makeValueNoise(w / 20, 34 * scale),
            this.makeValueNoise(w / 55, 12)
        ];
        const base = layout === 'highlands'
            ? this.height * (0.52 + this.random() * 0.08)
            : this.height * (0.60 + this.random() * 0.08);

        let envelope = null;
        if (layout === 'archipelago') {
            const count = 2 + Math.floor(this.random() * 2); // 2-3 landmasses
            const slot = w / count;
            const islands = [];
            for (let i = 0; i < count; i++) {
                islands.push({
                    c: slot * i + slot * (0.3 + this.random() * 0.4),
                    r: slot * (0.34 + this.random() * 0.12)
                });
            }
            envelope = (x) => {
                let e = 0;
                for (const isl of islands) {
                    const d = Math.abs(x - isl.c) / isl.r;
                    if (d < 1) e = Math.max(e, 1 - d * d);
                }
                return e;
            };
        }

        // Mainland never dips below the water line; archipelago is allowed
        // to sink between masses (that's what makes the open water gaps)
        const maxY = layout === 'archipelago' ? this.height + 70 : this.height - 85;
        const heightMap = new Float32Array(w);
        for (let x = 0; x < w; x++) {
            let y = base;
            for (const o of octaves) y += o(x);
            if (envelope) {
                const seaFloor = this.height + 70;
                y = seaFloor - (seaFloor - y) * Math.pow(Math.max(0, envelope(x)), 0.75);
            }
            heightMap[x] = Math.max(this.height * 0.15, Math.min(maxY, y));
        }

        // Light smoothing so slopes stay walkable
        for (let pass = 0; pass < 2; pass++) {
            for (let x = 1; x < w - 1; x++) {
                heightMap[x] = (heightMap[x - 1] + heightMap[x] + heightMap[x + 1]) / 3;
            }
        }
        return heightMap;
    }

    /**
     * Fill the land under the heightmap with a vertical soil-strata gradient
     */
    paintLandmass(heightMap) {
        const ctx = this.ctx;
        let minY = this.height;
        for (let x = 0; x < this.width; x++) minY = Math.min(minY, heightMap[x]);

        const strata = this.theme.strata;
        const grad = ctx.createLinearGradient(0, minY, 0, this.height);
        grad.addColorStop(0, strata[0]);
        grad.addColorStop(0.3, strata[1]);
        grad.addColorStop(0.65, strata[2]);
        grad.addColorStop(1, strata[3]);
        ctx.fillStyle = grad;

        ctx.beginPath();
        ctx.moveTo(-10, this.height + 10);
        ctx.lineTo(-10, heightMap[0]);
        for (let x = 0; x < this.width; x++) {
            ctx.lineTo(x, heightMap[x]);
        }
        ctx.lineTo(this.width + 10, heightMap[this.width - 1]);
        ctx.lineTo(this.width + 10, this.height + 10);
        ctx.closePath();
        ctx.fill();
    }

    /**
     * Subtle wavy sedimentary bands inside the soil (clipped to terrain)
     */
    addStrataBands() {
        const ctx = this.ctx;
        ctx.save();
        ctx.globalCompositeOperation = 'source-atop';
        const bands = 4 + Math.floor(this.random() * 3);
        for (let i = 0; i < bands; i++) {
            const baseY = this.height * (0.45 + this.random() * 0.5);
            const thickness = 8 + this.random() * 18;
            const wobble = this.makeValueNoise(300 + this.random() * 300, 14 + this.random() * 18);
            ctx.fillStyle = this.random() < 0.5 ? 'rgba(0, 0, 0, 0.10)' : 'rgba(255, 255, 255, 0.06)';
            ctx.beginPath();
            ctx.moveTo(0, baseY + wobble(0));
            for (let x = 24; x <= this.width; x += 24) ctx.lineTo(x, baseY + wobble(x));
            for (let x = this.width; x >= 0; x -= 24) ctx.lineTo(x, baseY + wobble(x) + thickness);
            ctx.closePath();
            ctx.fill();
        }
        ctx.restore();
    }

    /**
     * Scatter buried rocks through the soil (recolored terrain, still
     * destructible — pure texture)
     */
    addBuriedRocks() {
        const ctx = this.ctx;
        ctx.save();
        ctx.globalCompositeOperation = 'source-atop';
        const count = 24 + Math.floor(this.random() * 16);
        for (let i = 0; i < count; i++) {
            const x = this.random() * this.width;
            const y = this.height * 0.45 + this.random() * this.height * 0.5;
            const r = 4 + this.random() * 14;
            ctx.fillStyle = this.theme.rock[Math.floor(this.random() * this.theme.rock.length)];
            ctx.beginPath();
            ctx.ellipse(x, y, r, r * (0.6 + this.random() * 0.4), this.random() * Math.PI, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    /**
     * Carve winding cave tunnels underground plus a few open scoops in the
     * surface for koalas to shelter in
     */
    carveCaves(heightMap) {
        const ctx = this.ctx;
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.fillStyle = 'rgba(255,255,255,1)';

        const caves = 2 + Math.floor(this.random() * 3);
        for (let i = 0; i < caves; i++) {
            let x = 200 + this.random() * (this.width - 400);
            const surf = heightMap[Math.floor(x)];
            if (surf > this.height - 220) continue; // skip water gaps / low land
            let y = surf + 80 + this.random() * 120;
            let angle = this.random() * Math.PI;
            let r = 26 + this.random() * 22;
            const segments = 5 + Math.floor(this.random() * 6);
            for (let s = 0; s < segments; s++) {
                y = Math.max(surf + 50, Math.min(this.height - 140, y));
                ctx.beginPath();
                ctx.arc(x, y, r, 0, Math.PI * 2);
                ctx.fill();
                angle += (this.random() - 0.5) * 1.2;
                x += Math.cos(angle) * r * 1.2;
                y += Math.sin(angle) * r * 0.8;
                r *= 0.92 + this.random() * 0.12;
            }
        }

        // Shallow surface scoops (open-air foxholes)
        const scoops = 3 + Math.floor(this.random() * 3);
        for (let i = 0; i < scoops; i++) {
            const x = 150 + this.random() * (this.width - 300);
            const surfY = heightMap[Math.floor(x)];
            if (surfY > this.height - 180) continue;
            const r = 35 + this.random() * 30;
            ctx.beginPath();
            ctx.ellipse(x, surfY, r, r * 0.6, 0, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    /**
     * Hang 1-3 floating islands in the sky where there's clearance below
     */
    addFloatingIslands(heightMap) {
        const count = 1 + Math.floor(this.random() * 3);
        for (let i = 0; i < count; i++) {
            for (let attempt = 0; attempt < 12; attempt++) {
                const w = 180 + this.random() * 220;
                const x = 150 + this.random() * (this.width - 300 - w);
                const cx = x + w / 2;
                let minSurf = Infinity;
                for (let sx = Math.floor(x); sx < x + w; sx += 10) {
                    minSurf = Math.min(minSurf, heightMap[sx]);
                }
                const y = Math.max(140, minSurf - 260 - this.random() * 160);
                if (minSurf - y < 180) continue; // not enough air underneath
                this.paintIsland(cx, y, w);
                break;
            }
        }
    }

    /**
     * A floating island: wavy flat-ish top with a bulging, bumpy underbelly
     */
    paintIsland(cx, topY, w) {
        const ctx = this.ctx;
        const half = w / 2;
        const depth = 40 + this.random() * 50 + w * 0.15;

        const grad = ctx.createLinearGradient(0, topY, 0, topY + depth);
        grad.addColorStop(0, this.theme.strata[0]);
        grad.addColorStop(1, this.theme.strata[2]);
        ctx.fillStyle = grad;

        ctx.beginPath();
        ctx.moveTo(cx - half, topY + 8);
        const bumps = 5;
        for (let b = 0; b <= bumps; b++) {
            ctx.lineTo(cx - half + (w * b) / bumps, topY + (this.random() - 0.4) * 10);
        }
        const bottomBumps = 4 + Math.floor(this.random() * 3);
        for (let b = 0; b <= bottomBumps; b++) {
            const t = b / bottomBumps;
            const sag = Math.sin(Math.PI * t) * depth;
            ctx.lineTo(cx + half - w * t, topY + 10 + sag * (0.7 + this.random() * 0.5));
        }
        ctx.closePath();
        ctx.fill();
    }

    /**
     * Darken the soil with depth (clipped to terrain) — cheap fake lighting
     */
    applyDepthShading() {
        const ctx = this.ctx;
        ctx.save();
        ctx.globalCompositeOperation = 'source-atop';
        const grad = ctx.createLinearGradient(0, this.height * 0.35, 0, this.height);
        grad.addColorStop(0, 'rgba(0,0,0,0)');
        grad.addColorStop(1, this.theme.deepShade);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, this.width, this.height);
        ctx.restore();
    }

    /** Parse '#rrggbb' into [r, g, b] */
    hexToRgb(hex) {
        const v = parseInt(hex.slice(1), 16);
        return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    }

    /**
     * The "premium" finishing pass, done at pixel level:
     * - every walkable top surface gets a coat of the theme surface color
     *   (grass/sand/snow/crust) with a bright 2px highlight and the odd tuft
     * - every other solid edge (sides, undersides, cave ceilings) gets a
     *   2px dark outline rim, Worms-style
     */
    applySurfaceCoating() {
        const img = this.ctx.getImageData(0, 0, this.width, this.height);
        const d = img.data;
        const W = this.width;
        const H = this.height;

        // Solidity snapshot BEFORE painting, so the passes don't feed on
        // their own output
        const solid = new Uint8Array(W * H);
        for (let i = 0, p = 3; i < W * H; i++, p += 4) solid[i] = d[p] >= 128 ? 1 : 0;

        const surface = this.hexToRgb(this.theme.surface);
        const surfaceTop = this.hexToRgb(this.theme.surfaceTop);
        const outline = this.hexToRgb(this.theme.outline);
        const depth = this.theme.surfaceDepth;

        const paint = (idx, c) => {
            const p = idx * 4;
            d[p] = c[0];
            d[p + 1] = c[1];
            d[p + 2] = c[2];
            d[p + 3] = 255;
        };

        // Pass 1: coat top surfaces (air above, solid below).
        // Above-canvas counts as solid: terrain flush with the map top is a
        // ceiling, not ground (mirrors getVisualGroundY).
        for (let x = 0; x < W; x++) {
            let airRun = 0;
            for (let y = 0; y < H; y++) {
                const i = y * W + x;
                if (solid[i]) {
                    if (airRun >= 4) {
                        for (let k = 0; k < depth && y + k < H; k++) {
                            const j = (y + k) * W + x;
                            if (!solid[j]) break;
                            paint(j, k < 2 ? surfaceTop : surface);
                        }
                        // Occasional tuft poking up into the air
                        if (this.random() < 0.08) {
                            const tuftH = 2 + Math.floor(this.random() * 3);
                            for (let k = 1; k <= tuftH && y - k >= 0; k++) {
                                paint((y - k) * W + x, surfaceTop);
                            }
                        }
                    }
                    airRun = 0;
                } else {
                    airRun++;
                }
            }
        }

        // Pass 2: dark rim on side/bottom edges (skip grassed tops)
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                if (!solid[i]) continue;
                const airAbove =
                    (y >= 1 && !solid[i - W]) ||
                    (y >= 2 && !solid[i - 2 * W]) ||
                    (y >= 3 && !solid[i - 3 * W]);
                if (airAbove) continue;
                const airBeside =
                    (x >= 1 && !solid[i - 1]) || (x >= 2 && !solid[i - 2]) ||
                    (x + 1 < W && !solid[i + 1]) || (x + 2 < W && !solid[i + 2]) ||
                    (y + 1 < H && !solid[i + W]) || (y + 2 < H && !solid[i + 2 * W]);
                if (airBeside) paint(i, outline);
            }
        }

        this.ctx.putImageData(img, 0, 0);
    }

    /**
     * Sprinkle tiny themed decorations on top surfaces (flowers, pebbles,
     * ice crystals, glowing embers). Painted after the coating so they stay
     * crisp — they're a few pixels of destructible terrain like everything
     * else.
     */
    addSurfaceDecor() {
        if (!this._maskValid) this.snapshotGenAlpha();
        const count = 20 + Math.floor(this.random() * 14);
        for (let i = 0; i < count; i++) {
            const x = 60 + this.random() * (this.width - 120);
            const surfaces = this.getVisualGroundY(x);
            if (surfaces.length === 0) continue;
            const y = surfaces[Math.floor(this.random() * surfaces.length)];
            if (y < 60 || y > this.height - 100) continue;
            this.drawAccent(x, y);
            if (!this._maskValid) this.snapshotGenAlpha(x - 30, y - 40, 60, 50);
        }
    }

    /** One tiny themed decoration at a surface point */
    drawAccent(x, y) {
        const ctx = this.ctx;
        const accents = this.theme.accents;
        const color = accents[Math.floor(this.random() * accents.length)];
        ctx.save();
        ctx.translate(x, y);
        switch (this.theme.decorStyle) {
            case 'flowers': {
                const h = 5 + this.random() * 5;
                ctx.strokeStyle = '#3e7a2a';
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.moveTo(0, 0);
                ctx.lineTo(0, -h);
                ctx.stroke();
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.arc(0, -h - 2, 2.5, 0, Math.PI * 2);
                ctx.fill();
                ctx.fillStyle = '#ffe680';
                ctx.beginPath();
                ctx.arc(0, -h - 2, 1, 0, Math.PI * 2);
                ctx.fill();
                break;
            }
            case 'crystals': {
                const h = 6 + this.random() * 8;
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.moveTo(-3, 0);
                ctx.lineTo(0, -h);
                ctx.lineTo(3, 0);
                ctx.closePath();
                ctx.fill();
                break;
            }
            case 'pebbles': {
                ctx.fillStyle = color;
                for (let j = 0; j < 3; j++) {
                    ctx.beginPath();
                    ctx.ellipse((this.random() - 0.5) * 12, -1.5, 2 + this.random() * 2, 1.5, 0, 0, Math.PI * 2);
                    ctx.fill();
                }
                break;
            }
            case 'embers': {
                ctx.strokeStyle = color;
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(-4 - this.random() * 4, -1);
                ctx.lineTo(4 + this.random() * 4, -1);
                ctx.stroke();
                break;
            }
        }
        ctx.restore();
    }

    /**
     * Get visual ground surfaces at a given X coordinate
     */
    getVisualGroundY(x) {
        x = Math.floor(x);
        if (x < 0 || x >= this.width) return [];

        // At runtime this reads the COLLISION MASK — the simulation's single
        // source of truth, edited with plain arithmetic so it is identical
        // on every client. Only mid-generation (before the mask exists) does
        // it fall back to reading the canvas pixels.
        let data, stride, offset;
        if (this._maskValid) {
            data = this.mask;
            stride = this.width;
            offset = x;
        } else if (this._genAlpha) {
            // Generation: an alpha snapshot kept current as objects are
            // painted (instead of a GPU readback per column scanned)
            data = this._genAlpha;
            stride = this.width;
            offset = Math.floor(x);
        } else {
            data = this.ctx.getImageData(x, 0, 1, this.height).data;
            stride = 4;
            offset = 3;
        }
        const surfaces = [];

        // Scan from top to bottom, find all transitions from air to solid.
        // Start by treating the area above the image as SOLID, not air: terrain
        // pressed flush against the top edge is the map's ceiling/border, not a
        // surface you can stand on (there's no headroom inside the play area).
        // Without this, a map whose top row is solid (e.g. an imported image with
        // an opaque sky) reports a phantom surface at y=0, and characters get
        // spawned in the empty space above the map. A normal map with a
        // transparent sky still works: the first real air pixels build the streak
        // and the true ground surface below is detected normally.
        let previousWasAir = false; // Assume solid (border) above the image
        let airStreak = 0;          // No usable air above the top edge

        for (let y = 0; y < this.height - 10; y++) {
            const alpha = data[y * stride + offset];
            const isSolid = alpha >= 128;
            const isAir = !isSolid;

            if (previousWasAir && isSolid) {
                // Transition from air to solid = a surface!
                // Only count if there was meaningful air above (at least 3 pixels)
                if (airStreak >= 3) {
                    surfaces.push(y);
                }
                airStreak = 0;
            } else if (isAir) {
                airStreak++;
            }

            previousWasAir = isAir;
        }
        return surfaces;
    }

    /**
     * Find the first ground Y position at a given X coordinate
     * Used for loot crate placement
     */
    findGroundY(x) {
        const surfaces = this.getVisualGroundY(x);
        return surfaces.length > 0 ? surfaces[0] : null;
    }

    /**
     * Scatter destructible scenery (trees, boulders, shrubs) across the map.
     * All of it is painted into the terrain, so it blocks shots and blows up
     * like the ground itself. Explosive barrels are no longer painted here —
     * oil drums are live entities managed by Game.
     */
    /** Snapshot (or refresh a region of) the canvas alpha for generation-time scans. */
    snapshotGenAlpha(rx = 0, ry = 0, rw = this.width, rh = this.height) {
        const W = this.width;
        if (!this._genAlpha) this._genAlpha = new Uint8Array(W * this.height);
        const x0 = Math.max(0, Math.floor(rx)), y0 = Math.max(0, Math.floor(ry));
        const x1 = Math.min(W, Math.ceil(rx + rw)), y1 = Math.min(this.height, Math.ceil(ry + rh));
        if (x1 <= x0 || y1 <= y0) return;
        const w = x1 - x0;
        const d = this.ctx.getImageData(x0, y0, w, y1 - y0).data;
        const a = this._genAlpha;
        for (let y = y0, p = 3; y < y1; y++) {
            let i = y * W + x0;
            for (let x = 0; x < w; x++, p += 4) a[i++] = d[p];
        }
    }

    addMapObjects() {
        const placedObjects = []; // Track positions {x, y}
        this.snapshotGenAlpha();

        // Try to place an object anywhere on the map
        const tryPlaceObject = (draw, minSpacing) => {
            // Try up to 50 times to find a valid spot
            for (let attempt = 0; attempt < 50; attempt++) {
                const x = 80 + this.random() * (this.width - 160);
                const surfaces = this.getVisualGroundY(x);
                if (surfaces.length === 0) continue;

                // Pick a random surface from all available
                const y = surfaces[Math.floor(this.random() * surfaces.length)];

                // Skip if too close to the top edge or under water
                if (y < 60 || y > this.height - 90) continue;

                // Check distance from other objects
                let tooClose = false;
                for (const obj of placedObjects) {
                    if (Math.hypot(x - obj.x, y - obj.y) < minSpacing) {
                        tooClose = true;
                        break;
                    }
                }
                if (tooClose) continue;

                draw(x, y);
                // Later placements can stand on this object: refresh its area
                this.snapshotGenAlpha(x - 140, y - 300, 280, 340);
                placedObjects.push({ x, y });
                return true;
            }
            return false;
        };

        const trees = 9 + Math.floor(this.random() * 6);
        for (let i = 0; i < trees; i++) {
            tryPlaceObject((x, y) => this.createTree(x, y), 110);
        }

        const boulders = 5 + Math.floor(this.random() * 4);
        for (let i = 0; i < boulders; i++) {
            tryPlaceObject((x, y) => this.createBoulder(x, y), 90);
        }

        const shrubs = 6 + Math.floor(this.random() * 5);
        for (let i = 0; i < shrubs; i++) {
            tryPlaceObject((x, y) => this.createShrub(x, y), 70);
        }
    }

    /**
     * Draw a themed destructible tree
     */
    createTree(x, y) {
        switch (this.theme.treeStyle) {
            case 'pine': return this.drawPineTree(x, y);
            case 'cactus': return this.drawCactus(x, y);
            case 'dead': return this.drawDeadTree(x, y);
            default: return this.drawGumTree(x, y);
        }
    }

    /** Grassland gum tree: leaning trunk with layered canopy blobs */
    drawGumTree(x, y) {
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(x, y);

        const trunkW = 14 + this.random() * 10;
        const trunkH = 55 + this.random() * 55;
        const lean = (this.random() - 0.5) * 20;

        ctx.fillStyle = this.theme.trunk;
        ctx.beginPath();
        ctx.moveTo(-trunkW / 2, 2);
        ctx.quadraticCurveTo(lean / 2, -trunkH / 2, lean - trunkW / 3, -trunkH);
        ctx.lineTo(lean + trunkW / 3, -trunkH);
        ctx.quadraticCurveTo(lean / 2 + trunkW / 4, -trunkH / 2, trunkW / 2, 2);
        ctx.closePath();
        ctx.fill();

        // Layered canopy, dark base to light top, for depth
        const canopySize = 42 + this.random() * 30;
        const colors = this.theme.canopy;
        for (let layer = 0; layer < colors.length; layer++) {
            ctx.fillStyle = colors[layer];
            const spread = canopySize * (1 - layer * 0.22);
            ctx.beginPath();
            ctx.arc(lean - layer * 3, -trunkH - layer * 8, spread * 0.9, 0, Math.PI * 2);
            ctx.fill();
            for (let j = 0; j < 4 - layer; j++) {
                ctx.beginPath();
                ctx.arc(
                    lean + (this.random() - 0.5) * spread * 1.6,
                    -trunkH + (this.random() - 0.55) * spread,
                    spread * (0.4 + this.random() * 0.25),
                    0, Math.PI * 2
                );
                ctx.fill();
            }
        }
        ctx.restore();
    }

    /** Tundra pine: stacked triangle tiers on a stubby trunk */
    drawPineTree(x, y) {
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(x, y);

        const trunkW = 10 + this.random() * 6;
        const trunkH = 18 + this.random() * 18;
        ctx.fillStyle = this.theme.trunk;
        ctx.fillRect(-trunkW / 2, -trunkH, trunkW, trunkH + 2);

        const tiers = 3 + Math.floor(this.random() * 3);
        const baseW = 46 + this.random() * 26;
        const tierH = 26 + this.random() * 10;
        const colors = this.theme.canopy;
        let ty = -trunkH;
        for (let t = 0; t < tiers; t++) {
            const w = baseW * (1 - t / (tiers + 0.5));
            ctx.fillStyle = colors[Math.min(t, colors.length - 1)];
            ctx.beginPath();
            ctx.moveTo(-w / 2, ty);
            ctx.lineTo(w / 2, ty);
            ctx.lineTo(0, ty - tierH * 1.4);
            ctx.closePath();
            ctx.fill();
            ty -= tierH * 0.75;
        }
        ctx.restore();
    }

    /** Desert saguaro cactus: ribbed column with 1-2 arms */
    drawCactus(x, y) {
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(x, y);

        const h = 45 + this.random() * 45;
        const w = 16 + this.random() * 8;
        const colors = this.theme.canopy;
        const body = colors[Math.floor(this.random() * colors.length)];

        const column = (cx, top, cw, ch) => {
            ctx.fillStyle = body;
            ctx.beginPath();
            ctx.moveTo(cx - cw / 2, 0 - top);
            ctx.lineTo(cx - cw / 2, -top - ch + cw / 2);
            ctx.arc(cx, -top - ch + cw / 2, cw / 2, Math.PI, 0);
            ctx.lineTo(cx + cw / 2, -top);
            ctx.closePath();
            ctx.fill();
        };

        // Main column
        column(0, -2, w, h);

        // Arms: horizontal stub then a vertical rise
        const arms = 1 + Math.floor(this.random() * 2);
        for (let a = 0; a < arms; a++) {
            const side = a === 0 ? (this.random() < 0.5 ? -1 : 1) : (this.random() < 0.5 ? -1 : 1);
            const armY = h * (0.35 + this.random() * 0.3);
            const armLen = 12 + this.random() * 10;
            const armH = 16 + this.random() * 16;
            ctx.fillStyle = body;
            ctx.fillRect(side > 0 ? 0 : -w / 2 - armLen, -armY - w * 0.35, w / 2 + armLen, w * 0.7);
            column(side * (w / 2 + armLen - w * 0.35), armY - w * 0.35, w * 0.7, armH);
        }

        // Ribs
        ctx.strokeStyle = 'rgba(0, 60, 30, 0.35)';
        ctx.lineWidth = 1.5;
        for (let r = -1; r <= 1; r++) {
            ctx.beginPath();
            ctx.moveTo(r * w * 0.25, 0);
            ctx.lineTo(r * w * 0.25, -h + w / 2);
            ctx.stroke();
        }
        ctx.restore();
    }

    /** Volcanic dead tree: crooked bare branches */
    drawDeadTree(x, y) {
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(x, y);
        ctx.strokeStyle = this.theme.trunk;
        ctx.lineCap = 'round';

        const branch = (bx, by, angle, len, width, depth) => {
            const ex = bx + Math.cos(angle) * len;
            const ey = by + Math.sin(angle) * len;
            ctx.lineWidth = width;
            ctx.beginPath();
            ctx.moveTo(bx, by);
            ctx.lineTo(ex, ey);
            ctx.stroke();
            if (depth <= 0 || width < 2) return;
            const splits = 1 + Math.floor(this.random() * 2);
            for (let s = 0; s < splits; s++) {
                branch(ex, ey, angle + (this.random() - 0.5) * 1.4, len * (0.55 + this.random() * 0.2), width * 0.6, depth - 1);
            }
        };

        const trunkH = 40 + this.random() * 40;
        branch(0, 2, -Math.PI / 2 + (this.random() - 0.5) * 0.3, trunkH, 9 + this.random() * 5, 3);
        ctx.restore();
    }

    /**
     * Draw a themed boulder
     */
    createBoulder(x, y) {
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(x, y);

        const size = 22 + this.random() * 22;
        const [bodyColor, shadeColor] = this.theme.rock;

        // Irregular polygon body
        ctx.fillStyle = bodyColor;
        ctx.beginPath();
        const points = 7;
        for (let p = 0; p <= points; p++) {
            const a = Math.PI + (Math.PI * p) / points; // upper half arc
            const r = size * (0.8 + this.random() * 0.3);
            const px = Math.cos(a + Math.PI / 2) * r;
            const py = -size * 0.55 + Math.sin(a + Math.PI / 2) * r * 0.62;
            if (p === 0) ctx.moveTo(px, Math.min(py, 2));
            else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();

        // Shadowed underside
        ctx.fillStyle = shadeColor;
        ctx.beginPath();
        ctx.ellipse(size * 0.15, -size * 0.25, size * 0.6, size * 0.28, 0.15, 0, Math.PI * 2);
        ctx.fill();

        // Sun-lit top
        ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
        ctx.beginPath();
        ctx.ellipse(-size * 0.2, -size * 0.75, size * 0.45, size * 0.22, -0.25, 0, Math.PI * 2);
        ctx.fill();

        ctx.restore();
    }

    /**
     * Draw a small themed shrub (leafy clump, or a rock pile in dead/desert
     * themes)
     */
    createShrub(x, y) {
        const ctx = this.ctx;
        ctx.save();
        ctx.translate(x, y);

        if (this.theme.treeStyle === 'dead') {
            // Rubble pile
            for (let j = 0; j < 3; j++) {
                ctx.fillStyle = this.theme.rock[Math.floor(this.random() * this.theme.rock.length)];
                ctx.beginPath();
                ctx.ellipse((this.random() - 0.5) * 18, -4 - this.random() * 4, 5 + this.random() * 5, 4 + this.random() * 3, this.random() * Math.PI, 0, Math.PI * 2);
                ctx.fill();
            }
        } else {
            const colors = this.theme.canopy;
            for (let j = 0; j < 3; j++) {
                ctx.fillStyle = colors[Math.floor(this.random() * colors.length)];
                ctx.beginPath();
                ctx.arc((this.random() - 0.5) * 20, -6 - this.random() * 5, 8 + this.random() * 6, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        ctx.restore();
    }

    /**
     * Helper to find the Y coordinate of the ground at a given X
     * by scanning pixels from top to bottom.
     */
    getGroundY(x, startY = 0) {
        const surfaces = this.getVisualGroundY(x);
        if (surfaces.length > 0) {
            // Find the first surface that is >= startY
            const below = surfaces.find(s => s >= startY);
            if (below !== undefined) return below;

            // If none found below, return the top-most one as fallback
            return surfaces[0];
        }
        return this.height; // No ground found, return bottom of canvas
    }

    /**
     * Find the first ground surface BELOW a specific point
     * If no ground is found below, returns this.height
     */
    getGroundBelow(x, y) {
        const surfaces = this.getVisualGroundY(x);
        if (surfaces.length === 0) return this.height;

        // Find first surface >= y
        const below = surfaces.find(s => s >= y);
        return below !== undefined ? below : this.height;
    }

    /**
     * Find the actual top boundary of the map (highest Y with any terrain).
     * Useful for teleport and spawn systems to know where the "real" map starts.
     * Returns Y coordinate of the highest terrain pixel, or 0 if map is empty.
     */
    getMapTopBoundary() {
        if (!this.mask) return 0;

        const data = this.mask;
        const width = this.width;
        const height = this.height;

        // Sample columns across the map to find highest terrain
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x += 10) { // Sample every 10 pixels for speed
                if (data[y * width + x] !== 0) {
                    // Found terrain at this Y level
                    return y;
                }
            }
        }

        return 0; // No terrain found
    }

    /**
     * Find the "sky" position above a specific ground point.
     * This is the first air pixel when scanning upward from the ground.
     * Used for Worms-style teleport (drop from above the ground).
     * @param {number} x - X coordinate
     * @param {number} groundY - Y coordinate of the ground surface
     * @returns {number} Y coordinate of the sky position above the ground
     */
    getSkyAboveGround(x, groundY) {
        if (!this.mask) return Math.max(50, groundY - 100);

        const data = this.mask;
        const width = this.width;
        const minY = 5; // Never start above Y=5

        // Climb the open air above the ground, up to a reasonable drop
        // height (~100 px) or until a ceiling. (The old loop stopped at the
        // very first air pixel — right on the ground — every time.)
        let skyY = Math.max(minY, groundY - 100); // Default to a reasonable drop height
        const top = Math.max(minY, groundY - 100);
        const col = Math.floor(x);
        if (!data[(groundY - 1) * width + col]) {
            skyY = groundY - 1;
            for (let y = groundY - 2; y >= top; y--) {
                if (data[y * width + col]) break; // ceiling
                skyY = y;
            }
        }

        // IMPORTANT: Verify the found position is actually in open air
        // If ground is detected at skyY, scan DOWNWARD until we find free space
        let finalY = Math.max(minY, skyY);
        if (data[finalY * width + col]) {
            // We're inside ground! Scan downward to find open air
            for (let y = finalY; y < groundY - 30; y++) {
                if (!data[y * width + col]) {
                    // Found air below the obstruction
                    finalY = y;
                    break;
                }
            }
        }

        // Final safety clamp: must be at least minY
        return Math.max(minY, finalY);
    }

    /**
     * Check if a given X coordinate is a valid teleport destination.
     * Valid = within map bounds, has ground below, not in water.
     * @param {number} x - X coordinate to check
     * @param {number} waterLevel - Current water surface (it rises in sudden death)
     * @returns {Object} { valid: boolean, groundY: number, reason: string }
     */
    isValidTeleportTarget(x, waterLevel = this.height - 60) {
        // Check X bounds (leave margin at edges)
        if (x < 50 || x > this.width - 50) {
            return { valid: false, groundY: this.height, reason: 'outside_bounds' };
        }

        const groundY = this.getGroundY(x);

        // Check if ground is in water zone
        if (groundY >= waterLevel) {
            return { valid: false, groundY: groundY, reason: 'water' };
        }

        // Check if there's actual terrain at this X (not just empty column)
        if (groundY >= this.height - 10) {
            return { valid: false, groundY: groundY, reason: 'no_ground' };
        }

        return { valid: true, groundY: groundY, reason: 'ok' };
    }

    /**
     * Get surface normal at a given point
     */
    getSurfaceNormal(x, y) {
        const radius = 5;
        let nx = 0;
        let ny = 0;

        // Sample nearby pixels to find average "push out" direction
        for (let ox = -radius; ox <= radius; ox++) {
            for (let oy = -radius; oy <= radius; oy++) {
                if (this.checkCollision(x + ox, y + oy)) {
                    nx -= ox;
                    ny -= oy;
                }
            }
        }

        const len = Math.hypot(nx, ny);
        if (len === 0) return { x: 0, y: -1 }; // Default to up
        return { x: nx / len, y: ny / len };
    }

    /**
     * Add texture to terrain
     */
    addTerrainTexture() {
        const imageData = this.ctx.getImageData(0, 0, this.width, this.height);
        const data = imageData.data;

        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] > 0) { // If not transparent
                // Add noise
                const noise = (this.random() - 0.5) * 20;
                data[i] = Math.max(0, Math.min(255, data[i] + noise));
                data[i + 1] = Math.max(0, Math.min(255, data[i + 1] + noise));
                data[i + 2] = Math.max(0, Math.min(255, data[i + 2] + noise));
            }
        }

        this.ctx.putImageData(imageData, 0, 0);
    }

    /**
     * Update collision mask from visual terrain
     * @param {Object} region - Optional {x, y, width, height} to update only a specific area
     */
    updateCollisionMask(region = null) {
        this._spawnScanKey = null;
        this._genAlpha = null; // generation snapshot is superseded by the mask
        if (region && this.mask) {
            // Only update the specified region (read straight from the
            // visual canvas — no separate mask canvas)
            const x = Math.max(0, Math.floor(region.x));
            const y = Math.max(0, Math.floor(region.y));
            const w = Math.min(this.width - x, Math.ceil(region.width));
            const h = Math.min(this.height - y, Math.ceil(region.height));

            if (w <= 0 || h <= 0) return;

            const data = this.ctx.getImageData(x, y, w, h).data;

            for (let ry = 0; ry < h; ry++) {
                let src = ry * w * 4 + 3;
                let dst = (y + ry) * this.width + x;
                for (let rx = 0; rx < w; rx++, src += 4) {
                    this.mask[dst++] = data[src] < 128 ? 0 : 255;
                }
            }
            this.markDirty(x, y, w, h);
        } else {
            // FULL UPDATE (load / generation): one readback of the visual
            // canvas, binarised into the collision mask
            const data = this.ctx.getImageData(0, 0, this.width, this.height).data;
            const mask = this.mask || (this.mask = new Uint8Array(this.width * this.height));
            for (let i = 0, src = 3; i < mask.length; i++, src += 4) {
                mask[i] = data[src] < 128 ? 0 : 255;
            }
            this.rehashMask();
            this.dirtyAll = true;
        }
    }

    /**
     * Fingerprint the whole mask (load / generation / host repair) and
     * restart the edit hash from there.
     */
    rehashMask() {
        const data = this.mask;
        let h = FNV_OFFSET;
        // Hash solid/air run lengths rather than 2.9M single pixels
        let run = 0, solid = false;
        for (let i = 0; i < data.length; i++) {
            const s = data[i] !== 0;
            if (s === solid) { run++; continue; }
            h = hashInt(h, run);
            run = 1;
            solid = s;
        }
        h = hashInt(h, run);
        this.baseHash = h >>> 0;
        this.opHash = FNV_OFFSET;
        this.opCount = 0;
        this._maskValid = true;
        this._spawnScanKey = null; // new mask: spawn surfaces must be rescanned
    }

    /** Fold one terrain edit into the running edit hash. */
    noteMaskOp(code, a, b, c, d = 0) {
        let h = hashInt(this.opHash, code);
        h = hashNumber(h, a);
        h = hashNumber(h, b);
        h = hashNumber(h, c);
        h = hashNumber(h, d);
        this.opHash = h >>> 0;
        this.opCount++;
    }

    /**
     * Clear every mask pixel whose centre lies inside a circle. Plain
     * IEEE arithmetic — no canvas rasteriser involved — so every browser
     * carves exactly the same pixels.
     */
    carveMaskCircle(cx, cy, r) {
        if (!(r > 0)) return;
        const data = this.mask;
        const W = this.width, H = this.height;
        const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
        const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
        const r2 = r * r;
        for (let y = y0; y <= y1; y++) {
            const dy = y + 0.5 - cy;
            const dy2 = dy * dy;
            let idx = y * W + x0;
            for (let x = x0; x <= x1; x++, idx++) {
                const dx = x + 0.5 - cx;
                if (dx * dx + dy2 < r2) data[idx] = 0;
            }
        }
    }

    /** Mark a whole-pixel rectangle solid in the mask. */
    fillMaskRect(x, y, w, h) {
        const W = this.width, H = this.height;
        const x0 = Math.max(0, x), x1 = Math.min(W, x + w);
        const y0 = Math.max(0, y), y1 = Math.min(H, y + h);
        if (x1 <= x0) return;
        for (let py = y0; py < y1; py++) this.mask.fill(255, py * W + x0, py * W + x1);
    }

    /**
     * The collision mask as alternating air/solid run lengths (starting
     * with air). A whole map is a few thousand numbers — small enough to
     * ship to a client whose mask has drifted from the host's.
     */
    encodeMask() {
        const data = this.mask;
        const runs = [];
        let run = 0, solid = false;
        for (let i = 0; i < data.length; i++) {
            const s = data[i] !== 0;
            if (s === solid) { run++; continue; }
            runs.push(run);
            run = 1;
            solid = s;
        }
        runs.push(run);
        return runs;
    }

    /**
     * Replace the collision mask with one from encodeMask() and patch the
     * picture to match: pixels that became air are erased, pixels that
     * became solid are filled with plain soil. `hashes` carries the
     * sender's [baseHash, opHash, opCount] so both sides keep counting
     * edits from the same place.
     */
    applyMask(runs, hashes = null) {
        const mask = this.mask;
        const visual = this.ctx.getImageData(0, 0, this.width, this.height);
        const px = visual.data;
        let i = 0, solid = false;
        for (const run of runs) {
            const end = Math.min(mask.length, i + run);
            for (; i < end; i++) {
                mask[i] = solid ? 255 : 0;
                const a = i * 4 + 3; // alpha byte of this pixel
                if (!solid) {
                    if (px[a] !== 0) px[a] = 0;
                } else if (px[a] < 128) {
                    px[a - 3] = 101; px[a - 2] = 67; px[a - 1] = 33; px[a] = 255;
                }
            }
            solid = !solid;
        }
        this.ctx.putImageData(visual, 0, 0);
        this.dirtyAll = true;
        this._maskValid = true;
        if (hashes) {
            this.baseHash = hashes[0];
            this.opHash = hashes[1];
            this.opCount = hashes[2];
        } else {
            this.rehashMask();
        }
    }

    /**
     * Safety net for custom maps saved as a fully-opaque image (before the map
     * editor learned to auto-convert imported pictures). Such a map has no air
     * anywhere, so every pixel is solid and there's nowhere to play. If we
     * detect that, derive a playable terrain mask from the picture's brightness
     * — exactly what the editor now does on import — and rebuild the collision
     * mask. Maps that already contain air (drawn maps, silhouettes, and pictures
     * imported with the current editor) are left untouched.
     *
     * @returns {boolean} true if the terrain was converted
     */
    ensurePlayableTerrain() {
        const imageData = this.ctx.getImageData(0, 0, this.width, this.height);
        if (imageHasAir(imageData.data, this.width * this.height)) return false;

        deriveTerrainFromOpaqueImage(imageData.data, this.width, this.height);
        this.ctx.putImageData(imageData, 0, 0);
        this.updateCollisionMask();
        return true;
    }

    /**
     * Check if a point collides with terrain
     */
    checkCollision(x, y) {
        x = Math.floor(x);
        y = Math.floor(y);

        if (x < 0 || x >= this.width || y < 0 || y >= this.height) {
            return y >= this.height; // Below world = collision
        }

        return this.mask[y * this.width + x] !== 0;
    }



    /**
     * Deterministic per-crater PRNG (mulberry32, same as Game's) seeded from
     * the crater's own numbers, so every client carves identical lumps
     * without ever touching the shared seeded RNG stream.
     */
    createCraterRandom(cx, cy, radius) {
        const f = new Float32Array(1);
        const bits = new Int32Array(f.buffer);
        f[0] = cx; const ix = bits[0];
        f[0] = cy; const iy = bits[0];
        f[0] = radius; const ir = bits[0];
        let s = ((Math.imul(ix, 31) + Math.imul(iy, 131) + Math.imul(ir, 17)) || 1) >>> 0;
        return () => {
            s = (s + 0x6D2B79F5) >>> 0;
            let t = s;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    /**
     * Create explosion crater in terrain — WA-style: a chunky composite hole
     * with lumpy edges and a charred rim.
     */
    createCrater(cx, cy, radius, updateMask = true) {
        // Observers (instant replay) mirror every terrain edit
        this.onModify?.({ type: 'crater', x: cx, y: cy, r: radius });

        // Holes read bigger than the damage blast (the blast radius still
        // governs damage; this is pure terrain destruction)
        const r = radius * 1.15;

        // Lumpy satellite bites around the rim for real explosions; small
        // tool carves (blowtorch/drill/fire) stay clean circles
        const lobes = [];
        if (radius >= 24) {
            const rng = this.createCraterRandom(cx, cy, radius);
            const count = 3 + Math.floor(rng() * 3); // 3-5 lumps
            for (let i = 0; i < count; i++) {
                const a = rng() * Math.PI * 2;
                const dist = r * (0.55 + rng() * 0.4);
                const lr = r * (0.22 + rng() * 0.22);
                lobes.push({ x: cx + Math.cos(a) * dist, y: cy + Math.sin(a) * dist, r: lr });
            }
        }

        // 1. Char the terrain around the future hole. source-atop only tints
        //    pixels that exist, and the punch below removes the middle —
        //    what survives is a burnt rim hugging the lumpy edge.
        this.ctx.save();
        this.ctx.globalCompositeOperation = 'source-atop';
        this.ctx.fillStyle = 'rgba(28, 17, 10, 0.85)';
        this.ctx.beginPath();
        this.ctx.arc(cx, cy, r + 5, 0, Math.PI * 2);
        this.ctx.fill();
        for (const l of lobes) {
            this.ctx.beginPath();
            this.ctx.arc(l.x, l.y, l.r + 4, 0, Math.PI * 2);
            this.ctx.fill();
        }
        this.ctx.restore();

        // 2. Punch the hole: main blast + lumps. The picture is only for
        //    show — the hole the simulation sees is carved into the
        //    collision mask below, from the same circles.
        const holeR = r * Terrain.HOLE_FRACTION;
        this.ctx.save();
        this.ctx.globalCompositeOperation = 'destination-out';
        this.ctx.fillStyle = 'rgba(255,255,255,1)';
        this.ctx.beginPath();
        this.ctx.arc(cx, cy, holeR, 0, Math.PI * 2);
        this.ctx.fill();
        for (const l of lobes) {
            this.ctx.beginPath();
            this.ctx.arc(l.x, l.y, l.r, 0, Math.PI * 2);
            this.ctx.fill();
        }
        this.ctx.restore();

        // Everything painted above, charred rim included
        let reach = r + 5;
        for (const l of lobes) {
            reach = Math.max(reach, Math.hypot(l.x - cx, l.y - cy) + l.r + 4);
        }
        this.markDirty(cx - reach, cy - reach, reach * 2, reach * 2);

        if (updateMask) {
            // Canvas anti-aliasing differs between browsers and GPUs, so
            // the mask is never read back from the picture: it gets the
            // same circles carved with plain arithmetic.
            this.carveMaskCircle(cx, cy, holeR);
            for (const l of lobes) this.carveMaskCircle(l.x, l.y, l.r);
            this.noteMaskOp(1, cx, cy, radius);
        }
    }

    /**
     * Add a steel girder beam to the terrain (utility weapon).
     * Draws solid pixels onto the terrain canvas and refreshes the
     * collision mask for that region.
     */
    addGirder(cx, cy, width = 90, height = 12) {
        this.onModify?.({ type: 'girder', x: cx, y: cy, w: width, h: height });

        // Whole-pixel beam, so the picture and the collision mask (filled
        // with the same integers below) agree on every client
        const x = Math.round(cx - width / 2);
        const y = Math.round(cy - height / 2);
        width = Math.round(width);
        height = Math.round(height);

        this.ctx.save();
        this.ctx.globalCompositeOperation = 'source-over';

        // Steel beam body
        const gradient = this.ctx.createLinearGradient(x, y, x, y + height);
        gradient.addColorStop(0, '#9aa5b1');
        gradient.addColorStop(0.5, '#6b7684');
        gradient.addColorStop(1, '#4a525e');
        this.ctx.fillStyle = gradient;
        this.ctx.fillRect(x, y, width, height);

        // Top/bottom flanges
        this.ctx.fillStyle = '#3a414b';
        this.ctx.fillRect(x, y, width, 2);
        this.ctx.fillRect(x, y + height - 2, width, 2);

        // Rivets
        this.ctx.fillStyle = '#2c323a';
        for (let rx = x + 8; rx < x + width - 4; rx += 14) {
            this.ctx.beginPath();
            this.ctx.arc(rx, cy, 1.8, 0, Math.PI * 2);
            this.ctx.fill();
        }

        this.ctx.restore();
        this.markDirty(x, y, width, height);

        // The beam is solid ground now. (The instant-replay ghost terrain
        // has a picture but no mask.)
        if (this.mask) {
            this.fillMaskRect(x, y, width, height);
            this.noteMaskOp(2, x, y, width, height);
        }
    }

    /**
     * Check line of sight between two points
     */
    lineOfSight(x1, y1, x2, y2) {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const dist = Math.hypot(dx, dy);
        const steps = Math.max(1, Math.ceil(dist / 2)); // same point: one check, no 0/0

        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const x = x1 + dx * t;
            const y = y1 + dy * t;

            if (this.checkCollision(x, y)) {
                return false;
            }
        }
        return true;
    }

    /** The terrain picture itself (CPU-side: for export and read-back). */
    getCanvas() {
        return this.canvas;
    }

    /** Note that part of the picture changed since it was last drawn. */
    markDirty(x, y, w, h) {
        if (this.dirtyAll) return;
        // Nobody is drawing (hidden tab): stop collecting, copy it all later
        if (this.dirtyRects.length >= MAX_DIRTY_RECTS) {
            this.dirtyAll = true;
            this.dirtyRects.length = 0;
            return;
        }
        this.dirtyRects.push({ x, y, w, h });
    }

    /**
     * The terrain as the renderer should draw it. Drawing the CPU-side
     * canvas makes the browser upload the whole 2400x1200 picture again
     * after every edit, several milliseconds per explosion or blowtorch
     * frame; this copy lives on the GPU and only the edited parts travel.
     */
    getDisplayCanvas() {
        if (!this.displayCanvas) {
            this.displayCanvas = document.createElement('canvas');
            this.displayCanvas.width = this.width;
            this.displayCanvas.height = this.height;
            this.displayCtx = this.displayCanvas.getContext('2d');
            this.dirtyAll = true;
        }
        if (this.dirtyAll) {
            this.displayCtx.clearRect(0, 0, this.width, this.height);
            this.displayCtx.drawImage(this.canvas, 0, 0);
        } else {
            for (const r of this.dirtyRects) {
                const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
                const w = Math.min(this.width, Math.ceil(r.x + r.w)) - x;
                const h = Math.min(this.height, Math.ceil(r.y + r.h)) - y;
                if (w > 0 && h > 0) this.displayCtx.putImageData(this.ctx.getImageData(x, y, w, h), x, y);
            }
        }
        this.dirtyAll = false;
        this.dirtyRects.length = 0;
        return this.displayCanvas;
    }

    /** Give the GPU copy's memory back (rebuilt if it is drawn again). */
    releaseDisplayCanvas() {
        if (!this.displayCanvas) return;
        this.displayCanvas.width = this.displayCanvas.height = 0;
        this.displayCanvas = null;
        this.displayCtx = null;
    }

    /**
     * Scan the entire map for all valid spawn points (ground with air above).
     * This ensures the top half and multi-layered areas are all considered.
     */
    getAllSpawnPoints(options = {}) {
        if (!this.mask) return [];
        options = options || {};

        // The column scan is the expensive part and the koala spawner and the
        // hazard scatter both run it at match start with different top/water
        // limits. Scan once (unfiltered by height) per terrain state, then
        // filter — the result is identical to a fresh filtered scan.
        const key = `${this.baseHash}|${this.opHash}|${this.opCount}|${options.minX ?? ''}|${options.maxX ?? ''}`;
        if (this._spawnScanKey !== key) {
            this._spawnScan = this.scanSpawnSurfaces(options);
            this._spawnScanKey = key;
        }
        const topLimit = Math.max(1, Math.floor(options.topY || 0));
        const waterLevel = options.waterLevel !== undefined ? options.waterLevel : this.height - 60;
        const points = [];
        for (const p of this._spawnScan) {
            const surfaceY = p.y + 20;
            if (surfaceY < topLimit || surfaceY >= waterLevel) continue;
            points.push({ x: p.x, y: p.y });
        }
        log.debug(`🗺️ Found ${points.length} potential spawn points across the map.`);
        return points;
    }

    /** Every standable surface (all heights), see getAllSpawnPoints. */
    scanSpawnSurfaces(options = {}) {
        const points = [];
        options = { ...options, topY: 1, waterLevel: Infinity };

        // Respect map bounds so we never seed spawns in the dead zone above an
        // imported map, nor in/below the water line.
        const topLimit = Math.max(1, Math.floor(options.topY || 0));
        const waterLevel = options.waterLevel !== undefined
            ? options.waterLevel
            : this.height - 60;

        // Adaptive horizontal margins (fall back to a small inset on full maps).
        const minX = Math.max(20, Math.floor(options.minX ?? 20));
        const maxX = Math.min(this.width - 20, Math.floor(options.maxX ?? (this.width - 20)));

        const KOALA_CLEARANCE = 40; // vertical air a koala needs to stand

        // Scan columns across the map. We reuse getVisualGroundY() so the spawn
        // scan detects surfaces with the EXACT same logic the snap/physics path
        // uses (getGroundBelow). This keeps the two halves of the pipeline in
        // agreement and naturally surfaces every distinct level on multi-level
        // maps (no arbitrary vertical skipping).
        for (let x = minX; x <= maxX; x += 10) {
            const surfaces = this.getVisualGroundY(x);

            for (const surfaceY of surfaces) {
                // Skip surfaces above the real map top or at/below the water line.
                if (surfaceY < topLimit) continue;
                if (surfaceY >= waterLevel) continue;

                // Require enough headroom for the koala's body to stand here.
                let clearance = true;
                for (let cy = surfaceY - 1; cy > surfaceY - KOALA_CLEARANCE && cy > 0; cy--) {
                    if (this.checkCollision(x, cy)) {
                        clearance = false;
                        break;
                    }
                }
                if (!clearance) continue;

                // Require solid ground BENEATH the surface so we never spawn on a
                // thin floating sliver. Editor-drawn maps often leave a 1-2px
                // terrain detail near the top with open sky above it; that passes
                // the headroom check and leaves "just enough" air to fit a koala,
                // so characters end up stranded outside the playable area at the
                // very top. A real surface is backed by a meaningful slab of solid
                // terrain below it.
                const GROUND_DEPTH = 12; // px of terrain expected under a surface
                let solidBelow = 0;
                for (let dy = 0; dy < GROUND_DEPTH && surfaceY + dy < this.height; dy++) {
                    if (this.checkCollision(x, surfaceY + dy)) solidBelow++;
                }
                if (solidBelow < GROUND_DEPTH * 0.6) continue;

                points.push({ x, y: surfaceY - 20 });
            }
        }
        return points;
    }
}
