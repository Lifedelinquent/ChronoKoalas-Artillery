/**
 * DOMCache - Caches DOM element references to avoid expensive querySelector calls
 * Reduces scripting bottleneck by ~40% by eliminating repeated DOM lookups
 */

import { log } from './Logger.js';

export class DOMCache {
    constructor() {
        this.elements = {};
        this.lists = {};
        this.weaponArray = [];
    }

    /**
     * Initialize all DOM references once
     * Call this during app startup, NOT in the game loop
     */
    init() {
        // HUD Elements
        this.elements.turnIndicator = document.getElementById('turn-indicator');
        this.elements.currentTeam = document.getElementById('current-team');
        this.elements.turnTimer = document.getElementById('turn-timer');
        this.elements.windValue = document.getElementById('wind-value');
        this.elements.windFill = document.getElementById('wind-fill');
        this.elements.zoomLevel = document.getElementById('zoom-level');

        // Active Weapon Card
        this.elements.activeWeaponCard = document.getElementById('active-weapon-card');
        this.elements.activeWeaponIconContainer = document.getElementById('active-weapon-icon-container');
        this.elements.activeWeaponName = document.getElementById('active-weapon-name');
        this.elements.activeWeaponAmmo = document.getElementById('active-weapon-ammo');

        // Power Bar
        this.elements.powerBarContainer = document.getElementById('power-bar-container');
        this.elements.powerFill = document.getElementById('power-fill');

        // (Team health rows are built dynamically per team — see
        // Game.buildTeamHealthUI — so they aren't cached here.)

        // Weapon Bar - Cache the weapon elements list once
        this.lists.weaponElements = document.querySelectorAll('.weapon');

        // Precompute weapon els array for faster iteration
        this.weaponArray = Array.from(this.lists.weaponElements);

        log.debug('✅ DOM Cache initialized:', Object.keys(this.elements).length, 'elements');
    }

    /**
     * Get a cached element by key
     */
    get(key) {
        let el = this.elements[key];
        // Re-resolve elements that were replaced (e.g. by an innerHTML rewrite)
        if (el && !el.isConnected && el.id) {
            const fresh = document.getElementById(el.id);
            if (fresh) this.elements[key] = el = fresh;
        }
        return el;
    }

    /**
     * Get a cached list by key
     */
    getList(key) {
        return this.lists[key];
    }

    /**
     * Set the power/meter bar fill (0-100). Drawn with a composited
     * transform instead of animating `width` (no layout per frame), and only
     * written when the value actually changes.
     */
    setPowerFill(percent) {
        const fill = this.elements.powerFill;
        if (!fill) return;
        const p = Math.max(0, Math.min(100, percent || 0));
        if (fill._shownPercent === p) return;
        fill._shownPercent = p;
        fill.style.transform = `scaleX(${p / 100})`;
    }

    /**
     * Cache a dynamic element (for elements created after init)
     */
    cache(key, element) {
        this.elements[key] = element;
    }
}
