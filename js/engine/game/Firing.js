/**
 * Firing - Firing entry points (fireWeapon / fireTargettedWeapon).
 *
 * These do the checks every weapon shares (ammo, scheme unlock delay,
 * homing target), then hand over to the weapon type's behaviour in
 * weapons/WeaponBehaviors.js, and finally spend ammo.
 *
 * Installed onto Game.prototype (see the bottom of Game.js), so every
 * method runs with `this` bound to the Game instance.
 */

import { log } from '../../utils/Logger.js';
import { getWeaponBehavior } from '../../weapons/WeaponBehaviors.js';

export const Firing = {
    /**
     * Where a shot leaves the koala: up to `maxOffset` px along the aim from
     * the koala's chest, but pulled back so it never starts inside a wall or
     * past a koala standing point-blank (the projectile's first collision
     * sweep then hits that koala / wall instead of skipping it).
     */
    muzzlePoint(koala, angle, maxOffset = 30) {
        const ox = koala.x, oy = koala.y - 10;
        const cx = Math.cos(angle), cy = Math.sin(angle);
        let dist = 0;
        for (let d = 2; d <= maxOffset; d += 2) {
            const px = ox + cx * d, py = oy + cy * d;
            if (this.terrain.checkCollision(px, py)) break;
            let blocked = false;
            for (const team of this.teams) {
                for (const k of team.koalas) {
                    if (k === koala || !k.isAlive) continue;
                    const dx = px - k.x, dy = py - k.y;
                    if (dx * dx + dy * dy < 22 * 22) { blocked = true; break; }
                }
                if (blocked) break;
            }
            if (blocked) break;
            dist = d;
        }
        // Never closer than the koala's own body edge
        dist = Math.max(dist, Math.min(maxOffset, 12));
        return { x: ox + cx * dist, y: oy + cy * dist };
    },

    /**
     * Free continuation shots (2nd shotgun barrel, rope re-fire in the same
     * turn) are allowed even when the last unit of ammo was just spent.
     */
    isFreeContinuation(weapon) {
        if (weapon.type === 'shotgun' && this.shotgunShotsRemaining > 0) return true;
        if (weapon.type === 'rope' && this.ropeAmmoTurn === this.turnManager.turnCounter) return true;
        return false;
    },

    /**
     * Fire the current weapon along `angle` with `power` (0-1)
     */
    fireWeapon(angle, power) {
        const koala = this.getCurrentKoala();
        const weapon = this.weaponManager.currentWeapon;

        if (!koala || !weapon) {
            console.error('Cannot fire: no koala or weapon selected');
            return;
        }

        // Check ammo
        if (weapon.ammo <= 0 && !this.isFreeContinuation(weapon)) {
            log.debug('Out of ammo for', weapon.name);
            this.audioManager.playClick(); // Play click sound to indicate empty
            return;
        }

        // Scheme unlock delay
        if (!this.isWeaponAvailable(weapon)) {
            log.debug(`${weapon.name} locked for ${this.weaponDelayRemaining(weapon)} more round(s)`);
            this.audioManager.playClick();
            return;
        }

        // Homing missile needs its target placed first
        if (weapon.requiresTarget && !this.homingTarget) {
            this.createFloatingText(koala.x, koala.y - 40, 'Click to mark a target first!', '#ff6b6b');
            this.audioManager.playClick();
            return;
        }

        log.debug('Firing weapon:', weapon.name, 'angle:', angle, 'power:', power);

        // Any other weapon ends a pending shotgun pair (its second barrel
        // can't be banked across a weapon switch)
        if (weapon.type !== 'shotgun') this.shotgunShotsRemaining = 0;

        const behavior = getWeaponBehavior(weapon.type);
        const fire = behavior.fire || getWeaponBehavior('bazooka').fire;
        const result = fire(this, koala, weapon, angle, power);
        if (result === false) return;

        // Only a shot that actually went off makes noise / arms the replay
        this.audioManager.playFire(weapon.id);
        // Instant replay starts recording the moment a shot is taken
        if (!weapon.keepsTurn) this.instantReplay?.onShotFired();

        if (!behavior.selfAmmo && weapon.ammo !== Infinity) {
            weapon.ammo--;
            this.updateWeaponUI();
        }

        // UI listeners (tutorial, HUD hints) — never the simulation
        this.emit('weaponFired', { weapon, koala });
    },

    /**
     * Fire a targetted weapon (airstrike, teleport, girder) at a map point.
     * Returns true if it was used (false: refused, no ammo spent).
     */
    fireTargettedWeapon(weapon, targetX, targetY) {
        const koala = this.getCurrentKoala();
        if (!koala) return false;

        // Check ammo
        if (weapon.ammo <= 0) {
            log.debug('Out of ammo for', weapon.name);
            this.audioManager.playClick();
            return false;
        }

        // Scheme unlock delay
        if (!this.isWeaponAvailable(weapon)) {
            log.debug(`${weapon.name} locked for ${this.weaponDelayRemaining(weapon)} more round(s)`);
            this.audioManager.playClick();
            return false;
        }

        const behavior = getWeaponBehavior(weapon.type);
        if (!behavior.target) {
            console.warn('Unknown targetted weapon:', weapon.type);
            return false;
        }

        log.debug('Firing targetted weapon:', weapon.name, 'at', targetX, targetY);

        // Some (teleport, girder) can fail validation, in which case no ammo
        // is spent and no sound plays
        if (behavior.target(this, koala, weapon, targetX, targetY) === false) {
            this.audioManager.playClick();
            return false;
        }

        // A turn-ending strike also ends a pending shotgun pair
        if (!weapon.keepsTurn) {
            this.shotgunShotsRemaining = 0;
            this.instantReplay?.onShotFired();
        }

        this.audioManager.playFire(weapon.id);
        if (!weapon.utility) this.stats?.onShot(koala, weapon, null);

        if (weapon.ammo !== Infinity) {
            weapon.ammo--;
            log.debug('Ammo remaining:', weapon.ammo);
            this.updateWeaponUI();
        }
        this.emit('weaponFired', { weapon, koala });
        return true;
    }
};
