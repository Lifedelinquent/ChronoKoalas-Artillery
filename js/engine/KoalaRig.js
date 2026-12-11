/**
 * KoalaRig - the procedurally drawn, fully animated koala.
 *
 * Two halves:
 *  - drawKoalaRig(ctx, pose): stateless vector drawing of one koala from a
 *    pose (body, limbs, ears, scarf, face). Draws in the koala's local space
 *    (origin = koala centre, feet at y = +15, facing right; the caller
 *    mirrors for left-facing koalas and passes pose.flip so text-like
 *    extras such as "Zzz" can un-mirror themselves).
 *  - KoalaAnimator: per-koala animation/emotion state. Every frame it reads
 *    the game (health changes, flight, phase, projectiles, deaths, victory)
 *    and turns that into a pose: walk cycles, spring-driven ears, a scarf
 *    that flutters in the wind, blinking, eyes that track the action and a
 *    blended facial expression.
 *
 * RENDER-ONLY. Nothing here writes to koalas or the game, so it can use
 * Math.random / performance.now freely without touching lockstep
 * determinism. State lives in WeakMaps keyed by team (+ koala name) so the
 * instant replay's shallow koala copies map back onto the same state.
 */

const TAU = Math.PI * 2;

// Rig geometry (rig units; the rig is scaled by RIG_SCALE about the feet)
export const RIG_SCALE = 1.12;
const FOOT_Y = 15;
const HEAD_X = 1.5;
const HEAD_Y = -10;
const HEAD_RX = 12.5;
const HEAD_RY = 11;
const FRONT_SHOULDER = { x: 3, y: -2 };
const BACK_SHOULDER = { x: -4, y: -2 };
const WEAPON_PIVOT = { x: 5.5, y: 2.5 };
const RAISED_FRONT_SHOULDER = { x: 8, y: -2.5 };
const RAISED_BACK_SHOULDER = { x: -7, y: -2.5 };

// Palette
const OUTLINE = '#262a31';
const FUR = '#a7b0ba';
const FUR_SHADE = '#8a939e';
const FUR_DEEP = '#717a86';
const FUR_LIGHT = '#cbd2da';
const CREAM = '#f3eee6';
const EAR_INNER = '#ece5da';
const NOSE = '#323743';
const BROW = '#474d58';
const IRIS = '#3d2b1f';
const MOUTH = '#5b1f2a';
const TONGUE = '#ef7c8e';

// ---------------------------------------------------------------------------
// Expressions: numeric fields blend smoothly; flags switch instantly.
// brow: + angry (inner ends down), - worried. browY: + lower. browSkew: +
// raises the back brow. lidTop/lidBot: 0..1 eyelid closure. mouthCurve:
// + smile, - frown. mouthSkew: + raises the front corner (smirk).
// ---------------------------------------------------------------------------

const NUM_KEYS = ['brow', 'browY', 'browSkew', 'lidTop', 'lidBot', 'eyeScale', 'pupil',
    'mouthCurve', 'mouthOpen', 'mouthWidth', 'mouthSkew', 'blush'];

const NEUTRAL = {
    brow: 0, browY: 0, browSkew: 0, lidTop: 0.14, lidBot: 0, eyeScale: 1, pupil: 1,
    mouthCurve: 0.45, mouthOpen: 0, mouthWidth: 1, mouthSkew: 0, blush: 0.12
};

const EXPRESSION_DEFS = {
    content: {},
    ready: { brow: -0.35, browY: -1.2, lidTop: 0, eyeScale: 1.08, mouthCurve: 0.9, mouthOpen: 0.3, mouthWidth: 1.1, teeth: true, blush: 0.25 },
    focused: { brow: 0.5, browY: 0.5, browSkew: 0.9, lidTop: 0.32, lidBot: 0.12, mouthCurve: 0.35, mouthSkew: 0.8, mouthWidth: 0.85 },
    effort: { brow: 0.85, browY: 1, lidTop: 0.42, lidBot: 0.3, mouthCurve: -0.15, mouthOpen: 0.35, mouthWidth: 1.05, grit: true, tremble: 0.5, blush: 0.4 },
    shout: { brow: 0.7, browY: 0.6, lidTop: 0.2, mouthCurve: 0.2, mouthOpen: 0.95, mouthWidth: 1.05, teeth: true },
    watch: { brow: -0.35, browY: -1.4, lidTop: 0, eyeScale: 1.12, mouthCurve: 0, mouthOpen: 0.45, mouthWidth: 0.5 },
    whee: { brow: -0.4, browY: -1.3, lidTop: 0, eyeScale: 1.1, mouthCurve: 1, mouthOpen: 0.75, mouthWidth: 1.1, teeth: true, blush: 0.3 },
    nervous: { brow: -0.55, browY: -0.6, lidTop: 0.05, eyeScale: 1.05, mouthCurve: -0.1, mouthWidth: 0.9, wavy: true, sweat: true },
    worried: { brow: -0.7, browY: -0.8, lidTop: 0.08, mouthCurve: -0.55, mouthOpen: 0.15, mouthWidth: 0.85, sweat: true },
    scared: { brow: -0.85, browY: -1.8, lidTop: 0, eyeScale: 1.25, pupil: 0.6, mouthCurve: -0.5, mouthOpen: 0.35, mouthWidth: 0.9, wavy: true, sweat: true },
    panic: { brow: -1, browY: -2.2, lidTop: 0, eyeScale: 1.35, pupil: 0.5, mouthCurve: -0.3, mouthOpen: 1, mouthWidth: 0.95, teeth: true },
    terrified: { brow: -1, browY: -2, lidTop: 0, eyeScale: 1.3, pupil: 0.45, mouthCurve: -0.7, mouthOpen: 0.8, mouthWidth: 1.1, teeth: true, tears: true, tremble: 1 },
    hurt: { eyes: 'squeeze', brow: 0.6, browY: 0.6, mouthCurve: -0.5, mouthOpen: 0.85, mouthWidth: 1.15, teeth: true },
    dizzy: { eyes: 'spiral', brow: -0.3, mouthCurve: -0.1, mouthOpen: 0, mouthWidth: 0.8, wavy: true, tongue: true, dizzy: true },
    angry: { brow: 1, browY: 1.2, lidTop: 0.36, lidBot: 0.1, mouthCurve: -0.65, mouthOpen: 0.22, mouthWidth: 1, grit: true, vein: true, blush: 0.3 },
    sad: { brow: -0.8, browY: -0.4, lidTop: 0.38, mouthCurve: -0.85, mouthWidth: 0.85, tears: true },
    joy: { eyes: 'happy', brow: -0.35, browY: -1, mouthCurve: 1, mouthOpen: 0.75, mouthWidth: 1.15, teeth: true, blush: 0.55 },
    smug: { brow: 0.2, browSkew: -1.4, lidTop: 0.48, lidBot: 0.18, mouthCurve: 0.8, mouthSkew: 1, mouthWidth: 0.95, blush: 0.2 },
    ecstatic: { eyes: 'happy', brow: -0.5, browY: -1.5, mouthCurve: 1, mouthOpen: 1, mouthWidth: 1.3, teeth: true, blush: 0.7 },
    sleepy: { brow: -0.15, lidTop: 0.72, lidBot: 0.1, mouthCurve: 0.15, mouthWidth: 0.8 },
    asleep: { eyes: 'closed', brow: -0.1, browY: 0.3, mouthCurve: 0.2, mouthOpen: 0.14, mouthWidth: 0.45, zzz: true },
    yawn: { eyes: 'closed', brow: -0.4, browY: -0.6, mouthCurve: 0, mouthOpen: 1, mouthWidth: 0.7 },
    startled: { brow: -0.6, browY: -2.4, lidTop: 0, eyeScale: 1.35, pupil: 0.55, mouthCurve: -0.1, mouthOpen: 0.55, mouthWidth: 0.55, exclaim: true },
    tired: { brow: -0.5, browY: -0.2, lidTop: 0.45, mouthCurve: -0.25, mouthWidth: 0.85, sweat: true },
    dead: { eyes: 'x', brow: 0, mouthCurve: -0.2, mouthWidth: 0.8, tongue: true, blush: 0 }
};

/** Expression name → full definition (neutral numbers + flags). */
export const EXPRESSIONS = Object.fromEntries(
    Object.entries(EXPRESSION_DEFS).map(([k, v]) => [k, { ...NEUTRAL, ...v }])
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const angDist = (a, b) => ((a - b + Math.PI) % TAU + TAU) % TAU - Math.PI;
const gauss = (d, w) => Math.exp(-(d * d) / (w * w));
const ease = (rate, dt) => 1 - Math.exp(-rate * dt);

const shadeCache = new Map();
/** Lighten (amt > 0) or darken (amt < 0) a #rrggbb colour. Cached. */
export function shade(color, amt) {
    const key = color + '|' + amt;
    let out = shadeCache.get(key);
    if (out) return out;
    let hex = String(color || '#e74c3c').replace('#', '');
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    const n = parseInt(hex, 16);
    if (Number.isNaN(n) || hex.length !== 6) return color;
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    if (amt < 0) {
        r *= 1 + amt; g *= 1 + amt; b *= 1 + amt;
    } else {
        r += (255 - r) * amt; g += (255 - g) * amt; b += (255 - b) * amt;
    }
    out = `rgb(${r | 0},${g | 0},${b | 0})`;
    shadeCache.set(key, out);
    return out;
}

// Static shapes, built once
let HEAD_PATH = null;
// Cheap clip for the face plane: the plain head ellipse (clipping to the
// 96-vertex tufted outline every frame was the costly part)
let HEAD_CLIP = null;
let EAR_PATH = null;
let TORSO_PATH = null;

function buildPaths() {
    if (HEAD_PATH || typeof Path2D === 'undefined') return;

    // Head: an ellipse with fluffy cheek tufts and a little crown tuft
    HEAD_PATH = new Path2D();
    const N = 96;
    for (let i = 0; i <= N; i++) {
        const a = (i / N) * TAU;
        const cheek = gauss(angDist(a, 0.62), 0.3) + gauss(angDist(a, Math.PI - 0.55), 0.3);
        const crown = gauss(angDist(a, -Math.PI / 2 - 0.3), 0.2);
        const tuft = Math.pow(Math.max(0, Math.cos(a * 26)), 2);
        const r = 1 + (cheek * 0.085 + crown * 0.075) * tuft;
        const x = Math.cos(a) * HEAD_RX * r;
        const y = Math.sin(a) * HEAD_RY * r;
        if (i === 0) HEAD_PATH.moveTo(x, y); else HEAD_PATH.lineTo(x, y);
    }
    HEAD_PATH.closePath();

    HEAD_CLIP = new Path2D();
    HEAD_CLIP.ellipse(0, 0, HEAD_RX, HEAD_RY, 0, 0, TAU);

    // Ear (right-hand ear; mirrored for the back ear): a big fluffy disc
    EAR_PATH = new Path2D();
    for (let i = 0; i <= 64; i++) {
        const a = (i / 64) * TAU;
        const outward = Math.max(0, Math.cos(a + 0.7));
        const tuft = Math.pow(Math.max(0, Math.cos(a * 13)), 2);
        const r = 7 * (1 + 0.11 * outward * tuft);
        const x = Math.cos(a) * r, y = Math.sin(a) * r;
        if (i === 0) EAR_PATH.moveTo(x, y); else EAR_PATH.lineTo(x, y);
    }
    EAR_PATH.closePath();

    // Torso: a soft pear
    TORSO_PATH = new Path2D();
    TORSO_PATH.moveTo(-6.5, -4);
    TORSO_PATH.bezierCurveTo(-10.2, -1.5, -10.8, 9, -7.2, 13);
    TORSO_PATH.quadraticCurveTo(0, 15.6, 7.4, 13);
    TORSO_PATH.bezierCurveTo(10.9, 9, 10.3, -1.5, 6.6, -4);
    TORSO_PATH.quadraticCurveTo(0, -6.5, -6.5, -4);
    TORSO_PATH.closePath();
}

// Gradients are created in local coordinates and reused across transforms
const gradCache = new WeakMap();
function grad(ctx, key, make) {
    let m = gradCache.get(ctx);
    if (!m) { m = new Map(); gradCache.set(ctx, m); }
    let g = m.get(key);
    if (!g) { g = make(); m.set(key, g); }
    return g;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/**
 * Draw one koala from a pose. ctx must already be at the koala's position,
 * mirrored for left-facing koalas.
 */
export function drawKoalaRig(ctx, pose) {
    buildPaths();
    if (!HEAD_PATH) return;
    const P = pose;
    const team = P.teamColor || '#e74c3c';

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (P.alpha !== undefined && P.alpha < 1) ctx.globalAlpha *= P.alpha;

    // Scale about the feet so the koala stays planted
    ctx.translate(0, FOOT_Y);
    ctx.scale(RIG_SCALE, RIG_SCALE);
    ctx.translate(0, -FOOT_Y);

    const B = P.body;
    ctx.translate(B.x, -B.bob - B.hop);
    if (B.lean) {
        ctx.translate(0, FOOT_Y);
        ctx.rotate(B.lean);
        ctx.translate(0, -FOOT_Y);
    }

    const arms = solveArms(P);

    drawScarf(ctx, P, team);
    if (!arms.over) drawArm(ctx, BACK_SHOULDER, arms.back, FUR_SHADE);
    drawLeg(ctx, P, -1, true, true);
    drawLeg(ctx, P, 1, true, false);
    drawTorso(ctx, P, team);
    drawLeg(ctx, P, 1, false, true);
    if (P.weapon) drawWeapon(ctx, P);
    if (!arms.over) drawArm(ctx, FRONT_SHOULDER, arms.front, FUR);
    drawHead(ctx, P, team);
    if (arms.over) {
        // Raised arms come up in front of the head from the torso's sides
        drawArm(ctx, RAISED_BACK_SHOULDER, arms.back, FUR_SHADE);
        drawArm(ctx, RAISED_FRONT_SHOULDER, arms.front, FUR);
    } else if (arms.pawsOver) {
        drawPaw(ctx, arms.back[0], arms.back[1], FUR_SHADE);
        drawPaw(ctx, arms.front[0], arms.front[1], FUR);
    }

    ctx.restore();
}

function solveArms(P) {
    const t = P.t;
    const A = P.arms;
    let front, back, pawsOver = false, over = false;
    switch (A.mode) {
        case 'weapon': {
            const w = P.weapon;
            const ca = Math.cos(w.angle), sa = Math.sin(w.angle);
            const k = (P.recoil || 0) * 2.5;
            const px = WEAPON_PIVOT.x - ca * k, py = WEAPON_PIVOT.y - sa * k;
            front = [px + ca * 1.2, py + sa * 1.2];
            back = w.twoHanded
                ? [px + ca * 9.5 - sa * 0.8, py + sa * 9.5 + ca * 0.8]
                : [-7.5, 5.5];
            break;
        }
        case 'flail': {
            const a = t * 19;
            front = [18 + Math.cos(a) * 3, -11 + Math.sin(a) * 3.5];
            back = [-16 + Math.cos(a + 2.2) * 3, -11 + Math.sin(a + 2.2) * 3.5];
            over = true;
            break;
        }
        case 'cheer':
            front = [17, -15 + Math.sin(t * 11) * 2.5];
            back = [-15, -15 + Math.sin(t * 11 + 1.6) * 2.5];
            over = true;
            break;
        case 'chute':
            front = [16.5, -17];
            back = [-14.5, -17];
            over = true;
            break;
        case 'balance':
            front = [14.5, -3 + Math.sin(t * 9) * 1.5];
            back = [-12.5, -2 + Math.cos(t * 9) * 1.5];
            break;
        case 'startle':
            front = [15, -8];
            back = [-13, -8];
            break;
        case 'cheeks':
            front = [13.2, -5.5];
            back = [-9.8, -5];
            pawsOver = true;
            break;
        case 'belly':
            front = [4.5, 6.5];
            back = [-0.5, 7.5];
            break;
        case 'limp':
            front = [11, 9];
            back = [-9, 9.5];
            break;
        case 'rope': {
            const tx = A.target ? A.target.x : 1;
            const ty = A.target ? A.target.y : -24;
            front = [tx + 0.8, ty + 1.5];
            back = [tx - 0.8, ty - 1.5];
            pawsOver = true;
            break;
        }
        default: {
            const sw = Math.sin(P.legs.phase) * 2.8 * P.legs.amt;
            const br = P.body.breathe * 10;
            front = [9.2 + sw, 6.2 + br];
            back = [-8.8 - sw, 5.8 + br];
        }
    }
    return { front, back, pawsOver, over };
}

function drawPaw(ctx, x, y, color) {
    ctx.beginPath();
    ctx.arc(x, y, 2.35, 0, TAU);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
}

function drawArm(ctx, s, h, color) {
    const mx = (s.x + h[0]) / 2;
    const my = (s.y + h[1]) / 2 + 1.6;
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.quadraticCurveTo(mx, my, h[0], h[1]);
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 5.6;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = 3.5;
    ctx.stroke();
    drawPaw(ctx, h[0], h[1], color);
}

// footPos writes here (no object per call; callers read it immediately)
const FOOT = { fx: 0, fy: 0, rot: 0 };

function footPos(P, side) {
    const L = P.legs;
    let fx = side > 0 ? 4.6 : -3.4;
    let fy = 13.6;
    let rot = 0;
    switch (L.mode) {
        case 'tuck':
            fx = side > 0 ? 5.5 : -1;
            fy = 10.5;
            rot = -0.5;
            break;
        case 'dangle':
            fx += side * 0.8 + Math.sin(L.kick + side) * 1.8;
            fy = 15 + Math.cos(L.kick * 1.3 + side) * 1.2;
            rot = 0.3 * side;
            break;
        case 'limp':
            fx = side > 0 ? 6.5 : -5;
            fy = 14.2;
            rot = side * 0.4;
            break;
        default: { // ground (walk cycle blended by amt)
            const ph = L.phase + (side > 0 ? 0 : Math.PI);
            fx += Math.sin(ph) * 3.4 * L.amt;
            fy -= Math.max(0, -Math.cos(ph)) * 2.6 * L.amt;
            rot = Math.sin(ph) * 0.25 * L.amt;
        }
    }
    FOOT.fx = fx;
    FOOT.fy = fy;
    FOOT.rot = rot;
    return FOOT;
}

function drawLeg(ctx, P, side, leg, foot) {
    const hipX = side > 0 ? 3.6 : -3.4;
    const hipY = 9.5;
    const { fx, fy, rot } = footPos(P, side);
    const col = side > 0 ? FUR_SHADE : FUR_DEEP;

    if (leg) {
        ctx.beginPath();
        ctx.moveTo(hipX, hipY);
        ctx.lineTo(fx, fy);
        ctx.strokeStyle = OUTLINE;
        ctx.lineWidth = 6.2;
        ctx.stroke();
        ctx.strokeStyle = col;
        ctx.lineWidth = 4.4;
        ctx.stroke();
    }
    if (!foot) return;

    ctx.save();
    ctx.translate(fx, fy);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.ellipse(0.8, 0, 3.9, 2.4, 0, 0, TAU);
    ctx.fillStyle = col;
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
    // Toes
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.moveTo(3.1, -0.9); ctx.lineTo(4.1, -0.5);
    ctx.moveTo(3.3, 0.6); ctx.lineTo(4.3, 0.7);
    ctx.stroke();
    ctx.restore();
}

function drawTorso(ctx, P, team) {
    ctx.save();
    const br = P.body.breathe;
    ctx.translate(0, 13);
    ctx.scale(1 - br * 0.4, 1 + br);
    ctx.translate(0, -13);

    ctx.fillStyle = grad(ctx, 'torso', () => {
        const g = ctx.createLinearGradient(0, -6, 0, 15);
        g.addColorStop(0, FUR_LIGHT);
        g.addColorStop(0.45, FUR);
        g.addColorStop(1, FUR_SHADE);
        return g;
    });
    ctx.fill(TORSO_PATH);

    ctx.save();
    ctx.clip(TORSO_PATH);

    // Fluffy belly below the belt
    ctx.fillStyle = CREAM;
    ctx.beginPath();
    ctx.ellipse(1.6, 12, 5.8, 3.8, 0, 0, TAU);
    ctx.fill();

    // Team vest
    ctx.fillStyle = team;
    ctx.fillRect(-12, -8, 24, 15.8);
    ctx.fillStyle = 'rgba(255,255,255,0.2)';
    ctx.beginPath();
    ctx.ellipse(3, -1.5, 5.5, 3.6, -0.3, 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    ctx.beginPath();
    ctx.ellipse(-9.5, 3, 4, 9, 0, 0, TAU);
    ctx.fill();

    // Chest pocket
    ctx.fillStyle = shade(team, -0.2);
    ctx.fillRect(3.4, 1.6, 4.2, 3.6);
    ctx.strokeStyle = shade(team, -0.5);
    ctx.lineWidth = 0.7;
    ctx.strokeRect(3.4, 1.6, 4.2, 3.6);
    ctx.beginPath();
    ctx.moveTo(3.4, 2.8); ctx.lineTo(7.6, 2.8);
    ctx.stroke();

    // Bandolier with shells
    ctx.strokeStyle = shade(team, -0.45);
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(-9, -4);
    ctx.lineTo(3, 8);
    ctx.stroke();
    ctx.fillStyle = '#e9b949';
    for (let i = 0; i < 3; i++) {
        const sx = -6.6 + i * 3, sy = -1.6 + i * 3;
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(Math.PI / 4);
        ctx.fillRect(-0.7, -1.8, 1.4, 2.6);
        ctx.restore();
    }

    // Belt + buckle
    ctx.fillStyle = '#3a2e28';
    ctx.fillRect(-12, 7.6, 24, 2.2);
    ctx.fillStyle = '#f0c24b';
    ctx.fillRect(0.4, 7.2, 3, 3);
    ctx.fillStyle = '#3a2e28';
    ctx.fillRect(1.2, 8.1, 1.4, 1.2);
    ctx.restore();

    ctx.lineWidth = 1.3;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke(TORSO_PATH);
    ctx.restore();
}

// Scratch buffers for drawScarf (no arrays/objects allocated per frame)
const SCARF_TAILS = [
    { len: 4.6, w0: 3.4, off: 0 },
    { len: 3.4, w0: 2.6, off: 0.45 }
];
let scarfX = new Float64Array(16), scarfY = new Float64Array(16);

function drawScarf(ctx, P, team) {
    const angles = P.scarf;
    if (!angles || angles.length === 0) return;
    const ax = -6, ay = -4;
    const n = angles.length + 1; // points along the tail
    if (scarfX.length < n) { scarfX = new Float64Array(n * 2); scarfY = new Float64Array(n * 2); }
    const px = scarfX, py = scarfY;
    const lastA = angles[angles.length - 1];

    for (let ti = SCARF_TAILS.length - 1; ti >= 0; ti--) {
        const tl = SCARF_TAILS[ti];
        px[0] = ax; py[0] = ay;
        for (let i = 0; i < angles.length; i++) {
            const a = angles[i] + tl.off * (i + 1) * 0.5;
            px[i + 1] = px[i] + Math.cos(a) * tl.len;
            py[i + 1] = py[i] + Math.sin(a) * tl.len;
        }
        const halfW = (i) => tl.w0 * (1 - i / n * 0.55) / 2;

        ctx.beginPath();
        // Left edge, out to the tip
        for (let i = 0; i < n; i++) {
            const a = i < angles.length ? angles[i] : lastA;
            const w = halfW(i);
            const x = px[i] - Math.sin(a) * w, y = py[i] + Math.cos(a) * w;
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        // Notched tip
        ctx.lineTo(px[n - 1] - Math.cos(lastA) * 1.2, py[n - 1] - Math.sin(lastA) * 1.2);
        // Right edge, back to the knot
        for (let i = n - 1; i >= 0; i--) {
            const a = i < angles.length ? angles[i] : lastA;
            const w = halfW(i);
            ctx.lineTo(px[i] + Math.sin(a) * w, py[i] - Math.cos(a) * w);
        }
        ctx.closePath();
        ctx.fillStyle = ti === 0 ? shade(team, -0.12) : shade(team, -0.3);
        ctx.fill();
        ctx.lineWidth = 0.9;
        ctx.strokeStyle = OUTLINE;
        ctx.stroke();
    }
}

function drawWeapon(ctx, P) {
    const w = P.weapon;
    const k = (P.recoil || 0) * 2.5;
    ctx.save();
    ctx.translate(WEAPON_PIVOT.x - Math.cos(w.angle) * k, WEAPON_PIVOT.y - Math.sin(w.angle) * k);
    ctx.rotate(w.angle);
    w.draw(ctx, w.angle);
    ctx.restore();
}

function drawEar(ctx, x, y, side, angle, back) {
    ctx.save();
    // Pivot near the ear's base so it flops from the head
    ctx.translate(x - side * 3.5, y + 3.5);
    ctx.rotate(angle * side);
    ctx.translate(side * 3.5, -3.5);
    ctx.scale(side, 1);

    ctx.fillStyle = back ? FUR_SHADE : FUR;
    ctx.fill(EAR_PATH);
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke(EAR_PATH);

    ctx.fillStyle = back ? '#d9d2c6' : EAR_INNER;
    ctx.beginPath();
    ctx.ellipse(0.9, 0.7, 4.3, 4.6, 0, 0, TAU);
    ctx.fill();
    // White fluff
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let k = 0; k < 5; k++) {
        const a = -1.1 + k * 0.5;
        ctx.moveTo(0.9 + Math.cos(a) * 2, 0.7 + Math.sin(a) * 2);
        ctx.quadraticCurveTo(0.9 + Math.cos(a + 0.2) * 4, 0.7 + Math.sin(a + 0.2) * 4,
            0.9 + Math.cos(a) * 5.2, 0.7 + Math.sin(a) * 5.2);
    }
    ctx.stroke();
    ctx.restore();
}

function drawHead(ctx, P, team) {
    const B = P.body;
    const e = P.e;
    const f = P.flags;
    const t = P.t;

    ctx.save();
    ctx.translate(HEAD_X + B.headX, HEAD_Y + B.headY);
    ctx.rotate(B.headTilt);

    // Ears sit behind the head outline
    drawEar(ctx, -9.3, -6.6, -1, P.ears.back, true);
    drawEar(ctx, 10.2, -7.2, 1, P.ears.front, false);

    // Head
    ctx.fillStyle = grad(ctx, 'head', () => {
        const g = ctx.createRadialGradient(3, -5, 1, 0, 0, 15);
        g.addColorStop(0, FUR_LIGHT);
        g.addColorStop(0.55, FUR);
        g.addColorStop(1, FUR_SHADE);
        return g;
    });
    ctx.fill(HEAD_PATH);

    // Face plane shifts a touch toward where the koala looks
    const fx = P.look.x * 0.9;
    const fy = P.look.y * 0.6;

    ctx.save();
    ctx.clip(HEAD_CLIP);
    ctx.fillStyle = CREAM;
    ctx.beginPath();
    ctx.ellipse(2.6 + fx, 7.4 + fy, 7.4, 4.9, 0, 0, TAU);
    ctx.fill();
    if (P.headband) {
        ctx.fillStyle = '#f7f7f2';
        ctx.fillRect(-15, -8.6, 30, 3.4);
        ctx.fillStyle = '#d63a3a';
        ctx.beginPath();
        ctx.arc(3 + fx, -6.9, 1.4, 0, TAU);
        ctx.fill();
    }
    ctx.restore();

    ctx.lineWidth = 1.35;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke(HEAD_PATH);

    // Blush
    if (e.blush > 0.02) {
        ctx.fillStyle = `rgba(255, 120, 140, ${Math.min(0.75, e.blush * 0.85)})`;
        ctx.beginPath();
        ctx.ellipse(-7.6 + fx, 4.2 + fy, 2.6, 1.5, 0, 0, TAU);
        ctx.ellipse(11 + fx, 3.8 + fy, 2.1, 1.4, 0, 0, TAU);
        ctx.fill();
    }

    // Eyes + brows
    const eyes = [
        { x: -4.3 + fx, y: -2.2 + fy, sc: 0.94, side: -1 },
        { x: 8.6 + fx, y: -2.6 + fy, sc: 1.04, side: 1 }
    ];
    for (const eye of eyes) {
        drawEye(ctx, eye.x, eye.y, eye.sc, eye.side, e, f, P.look, P.blink || 0, t);
    }
    for (const eye of eyes) drawBrow(ctx, eye.x, eye.y, eye.sc, eye.side, e);

    if (f.tears) drawTears(ctx, eyes, t);

    // Nose
    const nx = 2.4 + fx * 1.1, ny = 1.6 + fy;
    ctx.beginPath();
    ctx.ellipse(nx, ny, 3.8, 4.7, 0, 0, TAU);
    ctx.fillStyle = NOSE;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = OUTLINE;
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.beginPath();
    ctx.ellipse(nx - 1.2, ny - 2, 1.4, 1, -0.4, 0, TAU);
    ctx.fill();
    ctx.fillStyle = '#17191e';
    ctx.beginPath();
    ctx.ellipse(nx - 1.4, ny + 3, 0.75, 0.5, 0.3, 0, TAU);
    ctx.ellipse(nx + 1.5, ny + 3.1, 0.75, 0.5, -0.3, 0, TAU);
    ctx.fill();

    // Mouth
    drawMouth(ctx, 2.6 + fx * 1.1, 8.4 + fy, e, f);

    if (f.sweat) drawSweat(ctx, t, P.seed || 0);
    if (f.vein) drawVein(ctx, t);

    // Hat (Cosmetics.drawHat draws at the old sprite's head top, (2, -19))
    if (P.drawHat) {
        ctx.save();
        ctx.translate(0, -HEAD_RY + 2.6);
        ctx.scale(1.15, 1.15);
        ctx.translate(-2, 19);
        P.drawHat(ctx);
        ctx.restore();
    }

    // Floating extras, un-mirrored so they read the right way round
    if (f.zzz || f.dizzy || f.exclaim) {
        ctx.save();
        ctx.scale(P.flip || 1, 1);
        if (f.zzz) drawZzz(ctx, t);
        if (f.dizzy) drawStars(ctx, t);
        if (f.exclaim) drawExclaim(ctx, t);
        ctx.restore();
    }

    ctx.restore();
}

function drawEye(ctx, ex, ey, sc, side, e, f, look, blink, t) {
    const rx = 2.75 * sc * e.eyeScale;
    const ry = 3.35 * sc * e.eyeScale;
    let style = f.eyes || 'open';
    const lid = Math.max(e.lidTop, blink);
    if (style === 'open' && lid > 0.93) style = 'closed';

    ctx.strokeStyle = OUTLINE;
    ctx.fillStyle = '#fff';
    ctx.beginPath();

    switch (style) {
        case 'closed':
            ctx.lineWidth = 1.35;
            ctx.moveTo(ex - rx, ey + 0.4);
            ctx.quadraticCurveTo(ex, ey + 2, ex + rx, ey + 0.4);
            ctx.stroke();
            return;
        case 'happy':
            ctx.lineWidth = 1.5;
            ctx.moveTo(ex - rx, ey + 1.2);
            ctx.quadraticCurveTo(ex, ey - ry * 1.2, ex + rx, ey + 1.2);
            ctx.stroke();
            return;
        case 'squeeze': {
            ctx.lineWidth = 1.5;
            const tipX = ex - side * rx * 0.9;
            ctx.moveTo(ex + side * rx, ey - ry * 0.75);
            ctx.lineTo(tipX, ey);
            ctx.lineTo(ex + side * rx, ey + ry * 0.75);
            ctx.stroke();
            return;
        }
        case 'x': {
            ctx.lineWidth = 1.4;
            const s = rx * 0.85;
            ctx.moveTo(ex - s, ey - s); ctx.lineTo(ex + s, ey + s);
            ctx.moveTo(ex + s, ey - s); ctx.lineTo(ex - s, ey + s);
            ctx.stroke();
            return;
        }
        case 'spiral': {
            ctx.ellipse(ex, ey, rx, ry, 0, 0, TAU);
            ctx.fill();
            ctx.lineWidth = 1.1;
            ctx.stroke();
            ctx.beginPath();
            const spin = t * 9 * side;
            for (let k = 0; k <= 30; k++) {
                const a = k * 0.42 + spin;
                const r = (k / 30) * rx * 0.95;
                const px = ex + Math.cos(a) * r, py = ey + Math.sin(a) * r * (ry / rx);
                if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            }
            ctx.lineWidth = 0.9;
            ctx.stroke();
            return;
        }
    }

    // Open eye: sclera, tracking iris, then eyelids clipped to the eye
    ctx.ellipse(ex, ey, rx, ry, 0, 0, TAU);
    ctx.fill();

    ctx.save();
    ctx.clip();
    const ir = 2.05 * sc * e.pupil * Math.min(1.15, e.eyeScale);
    const ix = ex + look.x * (rx - ir * 0.7);
    const iy = ey + look.y * (ry - ir * 0.7) + 0.3;
    ctx.fillStyle = IRIS;
    ctx.beginPath();
    ctx.arc(ix, iy, ir, 0, TAU);
    ctx.fill();
    ctx.fillStyle = '#0d0b0a';
    ctx.beginPath();
    ctx.arc(ix, iy, ir * 0.56, 0, TAU);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(ix - ir * 0.35, iy - ir * 0.42, Math.max(0.45, ir * 0.38), 0, TAU);
    ctx.arc(ix + ir * 0.38, iy + ir * 0.35, Math.max(0.25, ir * 0.16), 0, TAU);
    ctx.fill();

    if (lid > 0.02) {
        const base = ey - ry + 2 * ry * lid;
        const tilt = e.brow * ry * 0.32 * Math.min(1, lid * 8);
        const yl = base + side * tilt;
        const yr = base - side * tilt;
        ctx.fillStyle = FUR;
        ctx.beginPath();
        ctx.moveTo(ex - rx - 1, ey - ry - 1);
        ctx.lineTo(ex + rx + 1, ey - ry - 1);
        ctx.lineTo(ex + rx + 1, yr);
        ctx.lineTo(ex - rx - 1, yl);
        ctx.closePath();
        ctx.fill();
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(ex - rx - 1, yl);
        ctx.lineTo(ex + rx + 1, yr);
        ctx.stroke();
    }
    if (e.lidBot > 0.02) {
        const by = ey + ry - 2 * ry * e.lidBot;
        ctx.fillStyle = FUR;
        ctx.beginPath();
        ctx.moveTo(ex - rx - 1, ey + ry + 1);
        ctx.lineTo(ex - rx - 1, by + ry * 0.25);
        ctx.quadraticCurveTo(ex, by - ry * 0.35, ex + rx + 1, by + ry * 0.25);
        ctx.lineTo(ex + rx + 1, ey + ry + 1);
        ctx.closePath();
        ctx.fill();
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.moveTo(ex - rx - 1, by + ry * 0.25);
        ctx.quadraticCurveTo(ex, by - ry * 0.35, ex + rx + 1, by + ry * 0.25);
        ctx.stroke();
    }
    ctx.restore();

    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.ellipse(ex, ey, rx, ry, 0, 0, TAU);
    ctx.stroke();
}

function drawBrow(ctx, ex, ey, sc, side, e) {
    if (e.browHidden) return;
    const len = 2.5 * sc;
    let y = ey - 4.7 * sc * Math.max(1, e.eyeScale * 0.95) + e.browY * 0.9;
    if (side < 0) y -= e.browSkew * 1.3;
    else y += e.browSkew * 0.35;
    const a = e.brow * 1.5;
    const innerX = ex - side * len, outerX = ex + side * len;
    const innerY = y + a, outerY = y - a * 0.6;
    ctx.beginPath();
    ctx.moveTo(innerX, innerY);
    ctx.quadraticCurveTo(ex, (innerY + outerY) / 2 - 0.6, outerX, outerY);
    ctx.strokeStyle = BROW;
    ctx.lineWidth = 1.8;
    ctx.stroke();
}

function drawMouth(ctx, mx, my, e, f) {
    const w = 3.1 * e.mouthWidth;
    const c = e.mouthCurve;
    const o = e.mouthOpen;
    const lift = c * 1.5;
    const lx = mx - w, rx = mx + w;
    const ly = my - lift + e.mouthSkew * 0.3;
    const ry = my - lift - e.mouthSkew * 1.3;

    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.25;

    if (o < 0.1) {
        if (f.tongue) {
            ctx.fillStyle = TONGUE;
            ctx.beginPath();
            ctx.ellipse(mx + 1.4, my + 2, 1.6, 2.3, 0, 0, TAU);
            ctx.fill();
            ctx.lineWidth = 0.9;
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(mx + 1.4, my + 0.6);
            ctx.lineTo(mx + 1.4, my + 2.6);
            ctx.stroke();
            ctx.lineWidth = 1.25;
        }
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        if (f.wavy) {
            const n = 4;
            for (let i = 1; i <= n; i++) {
                const x0 = lx + ((rx - lx) * (i - 0.5)) / n;
                const x1 = lx + ((rx - lx) * i) / n;
                const y1 = ly + ((ry - ly) * i) / n;
                ctx.quadraticCurveTo(x0, y1 + (i % 2 ? 1.3 : -1.3), x1, y1);
            }
        } else {
            ctx.quadraticCurveTo(mx, my + c * 2.6, rx, ry);
        }
        ctx.stroke();
        return;
    }

    const topY = my + c * 0.9 - o * 0.9;
    const botY = my + c * 2.4 + o * 7.5;
    const mouthPath = () => {
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        ctx.quadraticCurveTo(mx, topY, rx, ry);
        ctx.quadraticCurveTo(mx, botY, lx, ly);
        ctx.closePath();
    };

    mouthPath();
    ctx.save();
    if (f.grit) {
        ctx.fillStyle = '#fff';
        ctx.fill();
        ctx.clip();
        const topMid = 0.25 * ly + 0.5 * topY + 0.25 * ry;
        const botMid = 0.25 * ly + 0.5 * botY + 0.25 * ry;
        const mid = (topMid + botMid) / 2;
        ctx.strokeStyle = '#8b8f98';
        ctx.lineWidth = 0.6;
        ctx.beginPath();
        ctx.moveTo(lx, mid);
        ctx.lineTo(rx, mid);
        for (const k of [-0.5, 0, 0.5]) {
            ctx.moveTo(mx + w * k, topMid - 2);
            ctx.lineTo(mx + w * k, botMid + 2);
        }
        ctx.stroke();
    } else {
        ctx.fillStyle = MOUTH;
        ctx.fill();
        ctx.clip();
        const botMid = 0.25 * ly + 0.5 * botY + 0.25 * ry;
        if (o > 0.3 || f.tongue) {
            ctx.fillStyle = TONGUE;
            ctx.beginPath();
            ctx.ellipse(mx + 0.4, botMid - 0.6, w * 0.62, 2.1, 0, 0, TAU);
            ctx.fill();
        }
        if (f.teeth) {
            ctx.fillStyle = '#fff';
            ctx.beginPath();
            ctx.moveTo(lx, ly - 2);
            ctx.quadraticCurveTo(mx, topY - 2, rx, ry - 2);
            ctx.lineTo(rx, ry + 1.6);
            ctx.quadraticCurveTo(mx, topY + 1.6, lx, ly + 1.6);
            ctx.closePath();
            ctx.fill();
        }
    }
    ctx.restore();
    mouthPath();
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 1.2;
    ctx.stroke();
}

function drawSweat(ctx, t, seed) {
    const ph = (t * 0.8 + seed) % 1;
    const x = 12.8, y = -8 + ph * 7;
    ctx.save();
    ctx.globalAlpha *= 1 - ph * 0.6;
    ctx.beginPath();
    ctx.moveTo(x, y - 2.8);
    ctx.quadraticCurveTo(x + 2.1, y + 0.4, x, y + 1.9);
    ctx.quadraticCurveTo(x - 2.1, y + 0.4, x, y - 2.8);
    ctx.fillStyle = '#9fdcff';
    ctx.fill();
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = '#3b8fc4';
    ctx.stroke();
    ctx.restore();
}

function drawTears(ctx, eyes, t) {
    ctx.save();
    ctx.strokeStyle = 'rgba(130, 205, 255, 0.9)';
    ctx.lineWidth = 1.5;
    for (const eye of eyes) {
        const x = eye.x + eye.side * 0.6;
        const y = eye.y + 2.6;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.quadraticCurveTo(x + eye.side * 1.2, y + 3.5, x + eye.side * 0.4, y + 7);
        ctx.stroke();
        const ph = (t * 1.6 + (eye.side > 0 ? 0.5 : 0)) % 1;
        ctx.fillStyle = 'rgba(130, 205, 255, 0.9)';
        ctx.beginPath();
        ctx.arc(x + eye.side * 0.4, y + 7 + ph * 8, 1.1 * (1 - ph * 0.5), 0, TAU);
        ctx.fill();
    }
    ctx.restore();
}

function drawVein(ctx, t) {
    const s = 1 + Math.sin(t * 12) * 0.15;
    ctx.save();
    ctx.translate(-6.5, -7.5);
    ctx.scale(s, s);
    ctx.strokeStyle = '#e2403f';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    for (let k = 0; k < 4; k++) {
        const a = k * Math.PI / 2 + Math.PI / 4;
        const cx = Math.cos(a) * 1.9, cy = Math.sin(a) * 1.9;
        ctx.moveTo(cx + Math.cos(a + 2.2) * 1.2, cy + Math.sin(a + 2.2) * 1.2);
        ctx.arc(cx, cy, 1.2, a + 2.2, a + 4.1);
    }
    ctx.stroke();
    ctx.restore();
}

function drawZzz(ctx, t) {
    ctx.save();
    for (let i = 0; i < 3; i++) {
        const ph = (t * 0.45 + i / 3) % 1;
        const x = 9 + ph * 9 + Math.sin(ph * 6) * 1.5;
        const y = -15 - ph * 15;
        const s = 1.3 + ph * 1.8;
        ctx.globalAlpha = Math.sin(ph * Math.PI);
        ctx.beginPath();
        ctx.moveTo(x - s, y - s);
        ctx.lineTo(x + s, y - s);
        ctx.lineTo(x - s, y + s);
        ctx.lineTo(x + s, y + s);
        ctx.strokeStyle = OUTLINE;
        ctx.lineWidth = 2.4;
        ctx.stroke();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.1;
        ctx.stroke();
    }
    ctx.restore();
}

function starPath(ctx, x, y, r) {
    ctx.beginPath();
    for (let k = 0; k < 10; k++) {
        const a = -Math.PI / 2 + k * Math.PI / 5;
        const rr = k % 2 ? r * 0.45 : r;
        ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
    }
    ctx.closePath();
}

function drawStars(ctx, t) {
    ctx.save();
    for (let i = 0; i < 3; i++) {
        const a = t * 5 + (i * TAU) / 3;
        const x = Math.cos(a) * 12;
        const y = -13 + Math.sin(a) * 3.5;
        ctx.globalAlpha = Math.sin(a) < 0 ? 0.55 : 1;
        starPath(ctx, x, y, 2.4);
        ctx.fillStyle = '#ffd84a';
        ctx.fill();
        ctx.lineWidth = 0.7;
        ctx.strokeStyle = OUTLINE;
        ctx.stroke();
    }
    ctx.restore();
}

function drawExclaim(ctx, t) {
    ctx.save();
    ctx.translate(13, -17);
    const pop = 1 + Math.max(0, Math.sin(t * 14)) * 0.12;
    ctx.scale(pop, pop);
    ctx.fillStyle = '#ffd84a';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.moveTo(-1.5, -7);
    ctx.lineTo(1.5, -7);
    ctx.lineTo(0.8, -1.2);
    ctx.lineTo(-0.8, -1.2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 1.3, 1.25, 0, TAU);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
}

// ---------------------------------------------------------------------------
// Held props for weapons without a sprite (drawn in weapon space: grip at
// the origin, +x along the aim)
// ---------------------------------------------------------------------------

export const TWO_HANDED = new Set(['bazooka', 'homing', 'mortar', 'shotgun', 'uzi', 'minigun',
    'longbow', 'blowtorch', 'drill', 'girder']);

export function drawHeldProp(ctx, id, angle, t) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 0.9;
    switch (id) {
        case 'handgun':
            ctx.fillStyle = '#3b3f46';
            ctx.fillRect(-1, -3.4, 10, 3.2);
            ctx.strokeRect(-1, -3.4, 10, 3.2);
            ctx.fillStyle = '#6b4a2b';
            ctx.fillRect(-1, -0.6, 2.8, 4.6);
            ctx.strokeRect(-1, -0.6, 2.8, 4.6);
            break;
        case 'uzi':
            ctx.fillStyle = '#2e3238';
            ctx.fillRect(-2, -3.6, 12, 3.8);
            ctx.strokeRect(-2, -3.6, 12, 3.8);
            ctx.fillRect(2.5, 0, 2.4, 5.5);
            ctx.strokeRect(2.5, 0, 2.4, 5.5);
            ctx.fillStyle = '#555b63';
            ctx.fillRect(10, -2.6, 3.5, 1.5);
            break;
        case 'minigun':
            ctx.fillStyle = '#4c535c';
            ctx.fillRect(-3, -4, 9, 7.5);
            ctx.strokeRect(-3, -4, 9, 7.5);
            ctx.strokeStyle = '#2b2f35';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            for (const yy of [-2.4, -0.2, 2]) { ctx.moveTo(6, yy); ctx.lineTo(22, yy); }
            ctx.stroke();
            ctx.fillStyle = '#8a929c';
            ctx.fillRect(15, -3.6, 2, 7);
            break;
        case 'longbow':
            ctx.strokeStyle = '#6b4423';
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            ctx.moveTo(4, -13);
            ctx.quadraticCurveTo(13, 0, 4, 13);
            ctx.stroke();
            ctx.strokeStyle = '#e8e2d0';
            ctx.lineWidth = 0.6;
            ctx.beginPath();
            ctx.moveTo(4, -13); ctx.lineTo(0, 0); ctx.lineTo(4, 13);
            ctx.stroke();
            ctx.strokeStyle = '#8b5a2b';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, 0); ctx.lineTo(18, 0);
            ctx.stroke();
            ctx.fillStyle = '#9aa3ad';
            ctx.beginPath();
            ctx.moveTo(21, 0); ctx.lineTo(17, -1.8); ctx.lineTo(17, 1.8); ctx.closePath();
            ctx.fill();
            break;
        case 'banana':
            ctx.fillStyle = '#f4d03f';
            ctx.beginPath();
            ctx.moveTo(0, 1);
            ctx.quadraticCurveTo(6, 6, 13, -1);
            ctx.quadraticCurveTo(7, 2, 1, -2);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = '#5a4a1a';
            ctx.fillRect(12, -2, 1.6, 1.6);
            break;
        case 'petrol': {
            ctx.fillStyle = 'rgba(80, 160, 90, 0.9)';
            ctx.beginPath();
            ctx.roundRect(0, -3.2, 8, 6.4, 2);
            ctx.fill(); ctx.stroke();
            ctx.fillRect(8, -1.3, 3.5, 2.6);
            ctx.strokeRect(8, -1.3, 3.5, 2.6);
            const fl = 1 + Math.sin(t * 30) * 0.25;
            ctx.fillStyle = '#ff9a2e';
            ctx.beginPath();
            ctx.ellipse(13.5, -0.5, 2 * fl, 1.4, 0, 0, TAU);
            ctx.fill();
            ctx.fillStyle = '#ffe066';
            ctx.beginPath();
            ctx.ellipse(13.2, -0.4, 1 * fl, 0.8, 0, 0, TAU);
            ctx.fill();
            break;
        }
        case 'sheep':
            ctx.fillStyle = '#f7f5ef';
            ctx.beginPath();
            for (const [x, y, r] of [[3, -1, 3.2], [6.5, -2.2, 3.3], [9.5, -0.6, 3], [6, 1.2, 3.2]]) {
                ctx.moveTo(x + r, y);
                ctx.arc(x, y, r, 0, TAU);
            }
            ctx.fill(); ctx.stroke();
            ctx.fillStyle = '#2b2b2b';
            ctx.beginPath();
            ctx.ellipse(13, 0, 2.4, 1.8, 0, 0, TAU);
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.beginPath();
            ctx.arc(13.6, -0.5, 0.6, 0, TAU);
            ctx.fill();
            break;
        case 'girder':
            ctx.fillStyle = '#b8bec6';
            ctx.fillRect(-2, -2.2, 22, 4.4);
            ctx.strokeRect(-2, -2.2, 22, 4.4);
            ctx.fillStyle = '#7d848d';
            for (let x = 1; x < 20; x += 4) {
                ctx.beginPath(); ctx.arc(x, 0, 0.8, 0, TAU); ctx.fill();
            }
            break;
        case 'drill':
            ctx.fillStyle = '#f1c40f';
            ctx.fillRect(-2, -3.6, 10, 7.2);
            ctx.strokeRect(-2, -3.6, 10, 7.2);
            ctx.fillStyle = '#c5ccd4';
            ctx.beginPath();
            ctx.moveTo(8, -3); ctx.lineTo(18, 0); ctx.lineTo(8, 3); ctx.closePath();
            ctx.fill(); ctx.stroke();
            ctx.beginPath();
            for (let k = 0; k < 3; k++) {
                const x = 9.5 + k * 2.6 + (t * 20 % 2.6);
                ctx.moveTo(x, -2.4 + k * 0.7); ctx.lineTo(x + 1.2, 2.4 - k * 0.7);
            }
            ctx.stroke();
            break;
        case 'dragonball': {
            // One cached unit gradient, scaled for the pulse (instead of a
            // new radial gradient every frame)
            const pulse = 1 + Math.sin(t * 12) * 0.12;
            ctx.save();
            ctx.translate(6, 0);
            ctx.scale(pulse, pulse);
            ctx.fillStyle = grad(ctx, 'dragonball', () => {
                const g = ctx.createRadialGradient(0, 0, 0.5 / pulse, 0, 0, 6);
                g.addColorStop(0, '#fffbe0');
                g.addColorStop(0.4, '#ffd54a');
                g.addColorStop(1, 'rgba(255,140,0,0)');
                return g;
            });
            ctx.beginPath();
            ctx.arc(0, 0, 6, 0, TAU);
            ctx.fill();
            ctx.restore();
            break;
        }
        case 'firepunch': {
            const fl = 1 + Math.sin(t * 25) * 0.2;
            ctx.fillStyle = 'rgba(255, 120, 30, 0.8)';
            ctx.beginPath();
            ctx.ellipse(2, 0, 4 * fl, 3, 0, 0, TAU);
            ctx.fill();
            ctx.fillStyle = 'rgba(255, 230, 120, 0.9)';
            ctx.beginPath();
            ctx.ellipse(2, 0, 2 * fl, 1.6, 0, 0, TAU);
            ctx.fill();
            break;
        }
        case 'surrender':
        case 'skip': {
            // Upright pole regardless of aim
            ctx.rotate(-angle);
            ctx.strokeStyle = '#7a5230';
            ctx.lineWidth = 1.3;
            ctx.beginPath();
            ctx.moveTo(0, 2); ctx.lineTo(0, -20);
            ctx.stroke();
            const wv = Math.sin(t * 8) * 1.2;
            ctx.fillStyle = id === 'skip' ? '#bfe3ff' : '#ffffff';
            ctx.strokeStyle = OUTLINE;
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.moveTo(0, -20);
            ctx.quadraticCurveTo(5, -21 + wv, 10, -19.5);
            ctx.lineTo(10, -13.5);
            ctx.quadraticCurveTo(5, -15 - wv, 0, -14);
            ctx.closePath();
            ctx.fill(); ctx.stroke();
            break;
        }
        default:
            break; // prod, kamikaze, parachute... empty paws
    }
    ctx.restore();
}

// ---------------------------------------------------------------------------
// Animator
// ---------------------------------------------------------------------------

const SLEEPY_AT = 16;   // seconds of calm before drooping eyelids
const ASLEEP_AT = 26;   // ...and nodding off (koalas sleep ~20 h a day)
const AIM_PHASES = new Set(['aiming', 'firing', 'armed']);
const THROWN = new Set(['grenade', 'cluster', 'banana', 'holygrenade', 'petrol', 'dynamite', 'mine', 'sheep']);

function newState(koala, now) {
    return {
        last: now,
        health: koala.health,
        x: koala.x, y: koala.y,
        onGround: !!koala.onGround,
        vyPrev: koala.vy || 0,
        e: { ...NEUTRAL },
        flags: EXPRESSIONS.content,
        exName: 'content',
        blinkT: 0.5 + Math.random() * 3,
        blink: 0,
        look: { x: 0.3, y: 0 },
        glance: { x: 0.3, y: 0 },
        glanceT: Math.random() * 2,
        glanceAtCurrent: false,
        walkPhase: 0,
        walkAmt: 0,
        earF: { a: 0, v: 0 },
        earB: { a: 0, v: 0 },
        scarf: [2.4, 2.3, 2.2],
        idle: Math.random() * 6,
        launched: false,
        airTime: 0,
        maxSpin: 0,
        wasCurrent: false,
        phase: null,
        seed: Math.random() * 100,
        timers: { hurt: 0, angry: 0, joy: 0, smug: 0, sad: 0, dizzy: 0, recoil: 0, shout: 0, ready: 0, startle: 0, yawn: 0 }
    };
}

export class KoalaAnimator {
    constructor() {
        this.maps = { live: new WeakMap(), replay: new WeakMap() };
        this.aliveSeen = new WeakMap();
        this.now = 0;
        this.dt = 1 / 60;
        this.t = 0;
        this.game = null;
        this.replay = false;
        this.shaking = false;
    }

    /** Call once per rendered frame before update(). */
    beginFrame(game, now = performance.now()) {
        this.dt = this.now ? clamp((now - this.now) / 1000, 0, 0.1) : 1 / 60;
        this.now = now;
        this.t = now / 1000;
        this.game = game;
        this.replay = game.phase === 'replay';

        const shake = game.camera?.shake;
        this.shaking = !!(shake && shake.time > 0 && shake.intensity > 3);

        // Deaths: teammates mourn, everyone else gloats
        if (this.replay || !game.teams) return;
        const died = [];
        for (const team of game.teams) {
            for (const k of team.koalas) {
                const was = this.aliveSeen.get(k);
                if (was === true && !k.isAlive) died.push(k);
                this.aliveSeen.set(k, k.isAlive);
            }
        }
        for (const d of died) {
            for (const team of game.teams) {
                for (const k of team.koalas) {
                    if (!k.isAlive || k === d) continue;
                    const s = this.stateFor(k);
                    if (k.team.alliance === d.team.alliance) s.timers.sad = 3.2;
                    else s.timers.smug = 2.6;
                }
            }
        }
    }

    stateFor(koala) {
        const map = this.replay ? this.maps.replay : this.maps.live;
        const teamKey = koala.team || koala;
        let byTeam = map.get(teamKey);
        if (!byTeam) { byTeam = new Map(); map.set(teamKey, byTeam); }
        // Per-team slot index (survives the per-frame copies instant replay
        // makes); names only as a fallback — two same-named koalas in one
        // team must not share a face
        const key = koala.slotIndex ?? koala.name;
        let s = byTeam.get(key);
        if (!s) { s = newState(koala, this.now); byTeam.set(key, s); }
        return s;
    }

    /** Advance one koala's animation and return its pose. */
    update(koala, isCurrent) {
        const g = this.game || {};
        const dt = this.dt;
        const t = this.t;
        let s = this.stateFor(koala);

        // Stale state (koala not drawn for a while, replay restart): rebase
        // so health/position jumps don't fire reactions
        if (this.now - s.last > 400) {
            s.health = koala.health;
            s.x = koala.x; s.y = koala.y;
            s.onGround = !!koala.onGround;
            s.launched = false;
        }
        s.last = this.now;

        const T = s.timers;
        for (const k in T) if (T[k] > 0) T[k] = Math.max(0, T[k] - dt);

        // --- Observe -------------------------------------------------------
        const dh = koala.health - s.health;
        s.health = koala.health;
        if (dh < -0.5) {
            T.hurt = 0.6;
            T.angry = Math.max(T.angry, 2.2 + Math.min(3, -dh / 15));
            T.joy = 0; T.smug = 0; T.yawn = 0;
            s.idle = 0;
        } else if (dh > 0.5) {
            T.joy = 1.8;
        }

        const dx = koala.x - s.x;
        s.x = koala.x; s.y = koala.y;
        const vx = koala.vx || 0;
        const vy = koala.vy || 0;
        const onGround = !!koala.onGround;
        const onRope = !!koala.onRope;
        const chute = !!koala.parachuteDeployed;
        const air = !onGround && !onRope && !chute;

        if (air && koala.wasLaunched) s.launched = true;
        if (!onGround) {
            s.airTime += dt;
            s.maxSpin = Math.max(s.maxSpin, Math.abs(koala.spinVel || 0));
        }
        if (onGround && !s.onGround) {
            const impact = Math.min(1, Math.abs(s.vyPrev) / 400);
            s.earF.v += 5 + 8 * impact;
            s.earB.v += 4 + 7 * impact;
            if (s.launched) T.dizzy = (s.maxSpin > 4 || s.airTime > 0.8) ? 1.9 : 1.0;
            s.launched = false;
            s.airTime = 0;
            s.maxSpin = 0;
        }
        s.onGround = onGround;
        s.vyPrev = vy;

        const walking = onGround && Math.abs(dx) > 0.04 && Math.abs(dx) < 12;
        if (walking) {
            s.walkPhase += Math.abs(dx) * 0.45;
            s.walkAmt = Math.min(1, s.walkAmt + dt * 8);
        } else {
            s.walkAmt = Math.max(0, s.walkAmt - dt * 6);
        }

        const phase = g.phase;
        if (isCurrent && !s.wasCurrent) {
            if (s.idle > SLEEPY_AT) T.startle = 0.9;
            else T.ready = 1.1;
            s.idle = 0;
        }
        s.wasCurrent = isCurrent;
        if (isCurrent && phase !== s.phase && AIM_PHASES.has(s.phase) &&
            (phase === 'projectile' || phase === 'retreat' || phase === 'rope' || phase === 'blowtorch' || phase === 'drill')) {
            T.recoil = 0.35;
            T.shout = 0.45;
        }
        s.phase = phase;

        // Nearest projectile (the thing everyone's watching)
        let threat = null, threatD = Infinity;
        const projectiles = g.projectiles || [];
        for (const p of projectiles) {
            if (!p) continue;
            const d = Math.hypot(p.x - koala.x, p.y - (koala.y - 8));
            if (d < threatD) { threatD = d; threat = p; }
        }
        const pSpeed = threat ? Math.hypot(threat.vx || 0, threat.vy || 0) : 0;
        const freshShot = isCurrent && (T.recoil > 0 || T.shout > 0);
        const danger = !!threat && !freshShot && ((pSpeed > 40 && threatD < 150) || threatD < 55);

        // Idle → drowsy → asleep
        const calm = !isCurrent && onGround && !danger && T.hurt <= 0 && T.angry <= 0 &&
            !g.victoryDance && !walking && phase !== 'countdown' && !koala.isDying;
        s.idle = calm ? s.idle + dt : 0;
        if (this.shaking && s.idle > SLEEPY_AT) {
            T.startle = 0.8;
            s.idle = 0;
        }
        if (s.idle > SLEEPY_AT && s.idle < ASLEEP_AT && T.yawn <= 0 && Math.random() < dt * 0.12) {
            T.yawn = 1.6;
        }

        // --- Pick an expression -------------------------------------------
        const lowHp = koala.health / (koala.maxHealth || 100) < 0.3;
        const dance = g.victoryDance;
        const inWater = typeof g.waterLevel === 'number' && koala.y > g.waterLevel - 6;
        const charging = isCurrent && !!g.weaponManager?.isCharging;
        let ex = 'content';
        if (koala.isDying) ex = 'terrified';
        else if (T.hurt > 0) ex = 'hurt';
        else if (inWater) ex = 'panic';
        else if (s.launched && air) ex = 'panic';
        else if (T.dizzy > 0) ex = 'dizzy';
        else if (dance) ex = koala.team?.alliance === dance.alliance ? 'ecstatic' : 'sad';
        else if (T.startle > 0) ex = 'startled';
        else if (danger) ex = threatD < 80 ? 'scared' : 'worried';
        else if (T.shout > 0 || (isCurrent && koala.isSwinging)) ex = 'shout';
        else if (T.joy > 0) ex = 'joy';
        else if (T.sad > 0) ex = 'sad';
        else if (T.smug > 0) ex = 'smug';
        else if (isCurrent) {
            if (onRope) ex = 'whee';
            else if (chute) ex = 'nervous';
            else if (air) ex = vy > 280 ? 'worried' : 'whee';
            else if (koala.isSliding) ex = 'worried';
            else if (charging) ex = 'effort';
            else if (T.ready > 0) ex = 'ready';
            else if (phase === 'projectile') ex = 'watch';
            else if (phase === 'retreat') ex = 'nervous';
            else if (AIM_PHASES.has(phase)) ex = T.angry > 0 ? 'angry' : 'focused';
            else ex = lowHp ? 'tired' : 'content';
        }
        else if (koala.isSliding || (air && vy > 280)) ex = 'worried';
        else if (T.angry > 0) ex = 'angry';
        else if (T.yawn > 0) ex = 'yawn';
        else if (s.idle > ASLEEP_AT) ex = 'asleep';
        else if (s.idle > SLEEPY_AT) ex = 'sleepy';
        else if (lowHp) ex = 'tired';

        const target = EXPRESSIONS[ex];
        const snap = ex === 'hurt' || ex === 'startled' || ex === 'shout';
        const k = ease(snap ? 30 : 11, dt);
        for (const key of NUM_KEYS) s.e[key] += (target[key] - s.e[key]) * k;
        s.flags = target;
        s.exName = ex;
        if (ex === 'sleepy') s.e.lidTop = clamp(s.e.lidTop + Math.sin(t * 0.9 + s.seed) * 0.004, 0, 0.9);

        // --- Blink ---------------------------------------------------------
        s.blinkT -= dt;
        if (s.blinkT <= 0) {
            s.blink = 0.16;
            s.blinkT = (ex === 'sleepy' ? 1.2 : 1.8) + Math.random() * 3.6;
            if (Math.random() < 0.18) s.blinkT = 0.28; // double blink
        }
        s.blink = Math.max(0, s.blink - dt);
        const blinkAmt = s.blink > 0 ? Math.sin((1 - s.blink / 0.16) * Math.PI) : 0;

        // --- Look ----------------------------------------------------------
        const flip = koala.facingLeft ? -1 : 1;
        const headWX = koala.x + flip * 3;
        const headWY = koala.y - 12;
        let tx = null, ty = null;
        if (threat && (pSpeed > 20 || threatD < 120)) {
            tx = threat.x; ty = threat.y;
        } else if (isCurrent && AIM_PHASES.has(phase)) {
            tx = headWX + Math.cos(koala.aimAngle || 0) * 100;
            ty = headWY + Math.sin(koala.aimAngle || 0) * 100;
        } else {
            s.glanceT -= dt;
            if (s.glanceT <= 0) {
                s.glanceT = 1.2 + Math.random() * 2.8;
                s.glanceAtCurrent = !isCurrent && Math.random() < 0.6;
                s.glance = { x: Math.random() * 1.6 - 0.6, y: Math.random() * 0.9 - 0.6 };
            }
            const cur = s.glanceAtCurrent ? g.getCurrentKoala?.() : null;
            if (cur && cur !== koala) { tx = cur.x; ty = cur.y - 10; }
        }
        let lx, ly;
        if (tx !== null) {
            const ddx = (tx - headWX) * flip, ddy = ty - headWY;
            const d = Math.hypot(ddx, ddy) || 1;
            const m = Math.min(1, d / 45);
            lx = (ddx / d) * m;
            ly = (ddy / d) * m;
        } else {
            lx = s.glance.x;
            ly = s.glance.y;
        }
        if (ex === 'panic' || ex === 'terrified') {
            lx += (Math.random() - 0.5) * 0.5;
            ly += (Math.random() - 0.5) * 0.5;
        }
        const lk = ease(16, dt);
        s.look.x += (clamp(lx, -1, 1) - s.look.x) * lk;
        s.look.y += (clamp(ly, -1, 1) - s.look.y) * lk;

        // --- Secondary motion: ears + scarf --------------------------------
        let earTarget = clamp(-vy * 0.0016, -0.55, 0.75) + Math.sin(t * 1.3 + s.seed) * 0.04;
        if (ex === 'sad' || ex === 'sleepy' || ex === 'asleep' || ex === 'tired') earTarget += 0.35;
        if (ex === 'startled' || ex === 'scared' || ex === 'panic' || ex === 'ready') earTarget -= 0.25;
        earTarget += Math.sin(s.walkPhase * 2) * 0.1 * s.walkAmt;
        s.earF.v += ((earTarget - s.earF.a) * 150 - s.earF.v * 9) * dt;
        s.earF.a += s.earF.v * dt;
        s.earB.v += ((earTarget * 0.9 - s.earB.a) * 120 - s.earB.v * 8) * dt;
        s.earB.a += s.earB.v * dt;
        s.earF.a = clamp(s.earF.a, -1, 1.2);
        s.earB.a = clamp(s.earB.a, -1, 1.2);

        const vxl = vx * flip;
        const windl = (g.wind || 0) * flip;
        const fxs = -30 - vxl * 0.5 + windl * 40;
        const fys = 22 - vy * 0.35;
        const base = Math.atan2(fys, fxs);
        const speedness = clamp(Math.hypot(vx, vy) / 200 + Math.abs(windl) * 0.6, 0, 1.5);
        for (let i = 0; i < s.scarf.length; i++) {
            const parent = i === 0 ? base : s.scarf[i - 1];
            const flutter = Math.sin(t * (7 + speedness * 7) + i * 1.3 + s.seed) * (0.1 + 0.25 * speedness);
            const tgt = parent + flutter;
            s.scarf[i] += angDist(tgt, s.scarf[i]) * ease(10 - i * 2, dt);
        }

        // --- Body ------------------------------------------------------------
        const f = target;
        const tremble = f.tremble ? f.tremble * 0.6 : 0;
        const recoil = T.recoil > 0 ? T.recoil / 0.35 : 0;
        let hop = 0;
        if (T.startle > 0) hop = Math.max(0, Math.sin((1 - T.startle / 0.9) * Math.PI * 1.6)) * 4;
        if (ex === 'joy' || ex === 'ready') hop = Math.abs(Math.sin(t * 9)) * 1.5;
        let headTilt = s.look.y * 0.12;
        if (ex === 'asleep') headTilt = 0.22 + Math.sin(t * 1.1 + s.seed) * 0.05;
        else if (ex === 'sad' || ex === 'tired') headTilt += 0.1;
        else if (ex === 'joy') headTilt += Math.sin(t * 6) * 0.08;
        else if (ex === 'ecstatic') headTilt += Math.sin(t * 8) * 0.12;
        else if (ex === 'dizzy') headTilt += Math.sin(t * 5) * 0.15;
        else if (ex === 'smug') headTilt -= 0.1;
        let lean = 0.07 * s.walkAmt;
        if (ex === 'effort') lean -= 0.05;
        if (ex === 'asleep') lean += 0.04;

        // --- Arms / legs -----------------------------------------------------
        const weapon = g.weaponManager?.currentWeapon;
        const holdWeapon = isCurrent && !!weapon && onGround && s.walkAmt < 0.3 && !koala.isDying &&
            phase !== 'retreat' && phase !== 'damage' && phase !== 'waiting' && !dance &&
            !(phase === 'projectile' && THROWN.has(weapon.id));

        let armMode = 'idle';
        let armTarget = null;
        if (koala.isDying) armMode = 'cheeks';
        else if (dance && koala.team?.alliance === dance.alliance) armMode = 'cheer';
        else if (onRope) {
            armMode = 'rope';
            const rs = g.ropeState;
            const anchor = rs && (rs.mode === 'attached' && rs.pivots?.length
                ? rs.pivots[rs.pivots.length - 1] : rs.hook);
            if (anchor) {
                const ax = anchor.x - koala.x, ay = anchor.y - (koala.y - 8);
                const d = Math.hypot(ax, ay) || 1;
                const kx = (ax / d) * 16 * flip, ky = -8 + (ay / d) * 16;
                armTarget = { x: kx / RIG_SCALE, y: (ky - FOOT_Y) / RIG_SCALE + FOOT_Y };
            }
        }
        else if (chute) armMode = 'chute';
        else if ((s.launched && air) || inWater) armMode = 'flail';
        else if (air) armMode = 'balance';
        else if (holdWeapon) armMode = 'weapon';
        else if (ex === 'startled') armMode = 'startle';
        else if (ex === 'joy' || ex === 'ecstatic') armMode = 'cheer';
        else if (ex === 'asleep') armMode = 'belly';

        let legMode = 'ground';
        if (!onGround) legMode = (onRope || chute || vy > -30) ? 'dangle' : 'tuck';

        // One pose object per koala, refilled every frame (no per-frame
        // allocation of the pose and its five sub-objects)
        const P = s.pose || (s.pose = {
            body: {}, legs: {}, arms: {}, ears: {}
        });
        P.t = t;
        P.flip = flip;
        P.seed = s.seed;
        P.e = s.e;
        P.flags = f;
        P.exName = ex;
        P.look = s.look;
        P.blink = blinkAmt;
        const body = P.body;
        body.x = (Math.random() - 0.5) * 2 * tremble - recoil * 1.2;
        body.bob = Math.abs(Math.sin(s.walkPhase)) * 1.3 * s.walkAmt;
        body.hop = hop;
        body.lean = lean;
        body.breathe = Math.sin(t * 2.4 + s.seed) * (ex === 'asleep' ? 0.045 : 0.025);
        body.headX = 0;
        body.headY = (Math.random() - 0.5) * tremble;
        body.headTilt = headTilt;
        P.legs.mode = legMode;
        P.legs.phase = s.walkPhase;
        P.legs.amt = s.walkAmt;
        P.legs.kick = t * 14;
        P.arms.mode = armMode;
        P.arms.target = armTarget;
        P.ears.front = s.earF.a;
        P.ears.back = s.earB.a;
        P.scarf = s.scarf;
        P.recoil = recoil;
        P.holdWeapon = holdWeapon;
        P.weaponId = weapon?.id;
        P.headband = holdWeapon && weapon?.id === 'kamikaze';
        P.weapon = null;
        P.drawHat = null;
        return P;
    }

    /** Pose for a corpse: X eyes, tongue out, limp. */
    deadPose(koala) {
        const t = this.t;
        return staticPose({ expression: 'dead', t, flip: koala.facingLeft ? -1 : 1, arms: 'limp', legs: 'limp', ears: 0.5 });
    }
}

/**
 * A pose with no per-koala state (menus, team editor preview, corpses).
 */
export function staticPose({
    expression = 'content', t = 0, flip = 1, arms = 'idle', legs = 'ground',
    look = { x: 0.35, y: 0.05 }, ears = null, blink = 0, teamColor
} = {}) {
    const ex = EXPRESSIONS[expression] || EXPRESSIONS.content;
    const e = {};
    for (const key of NUM_KEYS) e[key] = ex[key];
    const sway = Math.sin(t * 1.3) * 0.05;
    return {
        t, flip, seed: 0, teamColor,
        e, flags: ex, exName: expression,
        look, blink,
        body: {
            x: 0, bob: 0, hop: 0, lean: 0,
            breathe: Math.sin(t * 2.4) * 0.025,
            headX: 0, headY: 0, headTilt: 0
        },
        legs: { mode: legs, phase: 0, amt: 0, kick: t * 14 },
        arms: { mode: arms },
        ears: { front: ears ?? sway, back: ears ?? sway * 0.8 },
        scarf: [2.5 + Math.sin(t * 7) * 0.12, 2.4 + Math.sin(t * 7 + 1.3) * 0.15, 2.3 + Math.sin(t * 7 + 2.6) * 0.18],
        recoil: 0,
        weapon: null
    };
}
