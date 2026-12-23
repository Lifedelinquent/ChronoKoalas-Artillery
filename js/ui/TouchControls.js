/**
 * TouchControls - on-screen controls for phones and tablets.
 *
 * Buttons feed the same InputManager commands as the keyboard (press /
 * release of an action), so everything — including replays — works the
 * same. The battlefield itself takes gestures:
 *   - tap: aim at that point (or place a target for air strikes, teleport,
 *     girders and the homing marker)
 *   - one-finger drag: pan the camera
 *   - two-finger pinch: zoom
 *
 * Shown automatically on touch devices, or forced on/off in Settings.
 */

import { getSettings, onSettingsChange } from '../utils/Settings.js';

const BUTTONS = [
    // [action, label, cluster, extra class]
    ['left', '◀', 'move', ''],
    ['right', '▶', 'move', ''],
    ['aimUp', '▲', 'aim', ''],
    ['aimDown', '▼', 'aim', ''],
    ['jump', '⤴', 'act', 'small'],
    ['highJump', '⤒', 'act', 'small'],
    ['fire', 'FIRE', 'act', 'fire']
];

export function wantsTouchControls() {
    const mode = getSettings().touchControls;
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    return window.matchMedia?.('(pointer: coarse)').matches || 'ontouchstart' in window;
}

export class TouchControls {
    constructor({ onHelp }) {
        this.onHelp = onHelp;
        this.game = null;
        this.root = document.getElementById('touch-controls');
        this.build();
        onSettingsChange(() => this.updateVisibility());

        this.touches = new Map();
        this.onTouchStart = this.onTouchStart.bind(this);
        this.onTouchMove = this.onTouchMove.bind(this);
        this.onTouchEnd = this.onTouchEnd.bind(this);
    }

    build() {
        if (!this.root) return;
        this.root.innerHTML = '';
        const clusters = {};
        for (const name of ['move', 'aim', 'act']) {
            clusters[name] = document.createElement('div');
            clusters[name].className = `touch-cluster touch-${name}`;
        }

        for (const [action, label, cluster, extra] of BUTTONS) {
            const b = document.createElement('button');
            b.className = `touch-btn ${extra}`.trim();
            b.textContent = label;
            b.dataset.action = action;
            const press = (e) => {
                e.preventDefault();
                // Keep receiving this finger's events even if it slides off
                // the button, so the release always arrives
                try { b.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
                b.classList.add('down');
                this.game?.inputManager.dispatch({ t: 'press', a: action });
            };
            const release = (e) => {
                e.preventDefault();
                if (!b.classList.contains('down')) return;
                b.classList.remove('down');
                this.game?.inputManager.dispatch({ t: 'release', a: action });
            };
            b.addEventListener('pointerdown', press);
            b.addEventListener('pointerup', release);
            b.addEventListener('pointercancel', release);
            b.addEventListener('lostpointercapture', release);
            clusters[cluster].appendChild(b);
        }

        // Utility row: weapons, fuse, help
        const util = document.createElement('div');
        util.className = 'touch-cluster touch-util';
        const weapons = this.makeUtil('🎒', 'Weapons', () => this.game?.inputManager.toggleWeaponMenu());
        this.fuseBtn = this.makeUtil('⏱3', 'Grenade fuse', () => {
            const wm = this.game?.weaponManager;
            if (!wm) return;
            const next = (wm.timer % 5) + 1;
            this.game.inputManager.dispatch({ t: 'press', a: 'timer' + next });
            this.game.inputManager.dispatch({ t: 'release', a: 'timer' + next });
            this.syncFuseLabel();
        });
        const help = this.makeUtil('?', 'Controls', () => this.onHelp?.());
        // Only there while there is a shot (or homing marker) to call off
        this.cancelBtn = this.makeUtil('✕', 'Cancel shot', () => {
            this.game?.inputManager.dispatch({ t: 'press', a: 'cancel' });
            this.game?.inputManager.dispatch({ t: 'release', a: 'cancel' });
            this.syncButtons();
        });
        this.cancelBtn.classList.add('cancel', 'hidden');
        this.fireBtn = clusters.act.querySelector('.fire');
        util.append(this.cancelBtn, weapons, this.fuseBtn, help);

        const left = document.createElement('div');
        left.className = 'touch-side touch-left';
        left.append(clusters.move, clusters.aim);
        const right = document.createElement('div');
        right.className = 'touch-side touch-right';
        right.append(util, clusters.act);
        this.root.append(left, right);
    }

    /** Show the fuse the weapon manager actually has (keys can change it too). */
    syncFuseLabel() {
        const timer = this.game?.weaponManager?.timer;
        if (!this.fuseBtn || timer == null) return;
        const text = '⏱' + timer;
        if (this.fuseBtn.textContent !== text) this.fuseBtn.textContent = text;
    }

    /** Keep the buttons in step with the match (called on a timer). */
    syncButtons() {
        this.syncFuseLabel();
        const game = this.game;
        if (!game) return;
        this.cancelBtn?.classList.toggle('hidden', !game.inputManager.secondaryAffectsSim());
        const label = game.phase === 'armed' && game.isMyTurn() ? 'SHOOT' : 'FIRE';
        if (this.fireBtn && this.fireBtn.textContent !== label) this.fireBtn.textContent = label;
    }

    makeUtil(label, title, fn) {
        const b = document.createElement('button');
        b.className = 'touch-btn util';
        b.textContent = label;
        b.title = title;
        b.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            fn();
        });
        return b;
    }

    attach(game) {
        this.detach();
        this.game = game;
        this.canvas = game.canvas;
        this.canvas.addEventListener('touchstart', this.onTouchStart, { passive: false });
        this.canvas.addEventListener('touchmove', this.onTouchMove, { passive: false });
        this.canvas.addEventListener('touchend', this.onTouchEnd, { passive: false });
        this.canvas.addEventListener('touchcancel', this.onTouchEnd, { passive: false });
        this.updateVisibility();
        this.syncButtons();
        // The fuse can also change by keyboard or a CPU/replay: follow it
        clearInterval(this.syncTimer);
        this.syncTimer = setInterval(() => this.syncButtons(), 100);
    }

    detach() {
        if (this.canvas) {
            this.canvas.removeEventListener('touchstart', this.onTouchStart);
            this.canvas.removeEventListener('touchmove', this.onTouchMove);
            this.canvas.removeEventListener('touchend', this.onTouchEnd);
            this.canvas.removeEventListener('touchcancel', this.onTouchEnd);
        }
        clearInterval(this.syncTimer);
        this.syncTimer = null;
        this.game = null;
        this.canvas = null;
        this.touches.clear();
        this.pinch = null;
        this.updateVisibility();
    }

    updateVisibility() {
        if (!this.root) return;
        const show = !!this.game && !this.game.isReplay && wantsTouchControls();
        this.root.classList.toggle('hidden', !show);
        document.body.classList.toggle('touch-mode', show);
    }

    // ---------------------------------------------------- canvas gestures

    onTouchStart(e) {
        e.preventDefault();
        for (const t of e.changedTouches) {
            this.touches.set(t.identifier, {
                x: t.clientX, y: t.clientY, startX: t.clientX, startY: t.clientY,
                moved: false, start: performance.now()
            });
        }
        if (this.touches.size === 2 && this.game) {
            const [a, b] = [...this.touches.values()];
            this.pinch = {
                // Two fingers on the same spot would make the ratio 0/0
                dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
                zoom: this.game.camera.zoom
            };
        }
    }

    onTouchMove(e) {
        e.preventDefault();
        const im = this.game?.inputManager;
        if (!im) return;
        for (const t of e.changedTouches) {
            const s = this.touches.get(t.identifier);
            if (!s) continue;
            const dx = t.clientX - s.x;
            const dy = t.clientY - s.y;
            s.x = t.clientX;
            s.y = t.clientY;
            if (Math.hypot(s.x - s.startX, s.y - s.startY) > 12) s.moved = true;

            if (this.touches.size === 1 && s.moved) {
                im.panCamera(dx, dy);
            }
        }
        if (this.touches.size === 2 && this.pinch) {
            const [a, b] = [...this.touches.values()];
            const dist = Math.hypot(a.x - b.x, a.y - b.y);
            const zoom = this.pinch.zoom * (dist / this.pinch.dist);
            if (Number.isFinite(zoom)) im.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, zoom);
        }
    }

    onTouchEnd(e) {
        e.preventDefault();
        const im = this.game?.inputManager;
        for (const t of e.changedTouches) {
            const s = this.touches.get(t.identifier);
            this.touches.delete(t.identifier);
            if (!s || !im || this.pinch || this.pinchEnded) continue;
            // A tap (not a drag): aim there, or place a target
            if (!s.moved && performance.now() - s.start < 500) {
                this.tap(t.clientX, t.clientY);
            }
        }
        // A pinch ends as soon as a finger lifts (a stale pinch would keep
        // swallowing taps and zoom from an outdated distance)
        if (this.touches.size < 2) {
            if (this.pinch) this.pinchEnded = this.touches.size > 0;
            this.pinch = null;
        }
        // The finger left over from a pinch shouldn't count as a tap
        if (this.touches.size === 0) this.pinchEnded = false;
    }

    tap(clientX, clientY) {
        const game = this.game;
        const im = game.inputManager;
        // A tap beside the open weapon menu only closes it
        if (im.isWeaponMenuOpen) {
            im.closeWeaponMenu();
            return;
        }
        const p = im.screenToWorld(clientX, clientY);
        const weapon = game.weaponManager.currentWeapon;
        const placesTarget = weapon && game.phase === 'aiming' &&
            (weapon.targetted || (weapon.requiresTarget && !game.homingTarget));

        if (placesTarget) {
            im.dispatch({ t: 'pdown', x: p.x, y: p.y });
            im.dispatch({ t: 'pup' });
        } else {
            im.pointerMoveWorld(p.x, p.y);
        }
    }
}
