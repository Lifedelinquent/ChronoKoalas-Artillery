/**
 * LootManager - Handles weighted random loot crate spawning
 */

import { log } from '../utils/Logger.js';

export class LootManager {
    constructor(game) {
        this.game = game;

        // Global settings
        this.crateDropChance = 0.33; // chance per turn
        this.maxCratesOnMap = 5;

        // Active crates on the map
        this.crates = [];

        // Monotonic crate id (deterministic, so it matches on every client)
        this.nextCrateId = 1;

        // Category weights: weapon crates most common, then health, then utility
        this.categoryWeights = {
            health: 30,
            weapon: 50,
            utility: 20
        };

        // Health crates: a fixed dose of HP
        this.healthLootTable = [
            { id: 'health_small', name: 'Health Pack', weight: 65, healAmount: 25, rarity: 'common' },
            { id: 'health_medium', name: 'Big Health Pack', weight: 30, healAmount: 50, rarity: 'uncommon' },
            { id: 'health_large', name: 'Mega Health Pack', weight: 5, healAmount: 100, rarity: 'legendary' }
        ];

        // Weapon crates: extra ammo, including the crate-only heavy hitters
        this.weaponLootTable = [
            { id: 'cluster', name: 'Cluster Bombs', weight: 10, ammo: 2, rarity: 'common' },
            { id: 'petrol', name: 'Petrol Bombs', weight: 9, ammo: 2, rarity: 'common' },
            { id: 'mine', name: 'Mines', weight: 9, ammo: 1, rarity: 'common' },
            { id: 'longbow', name: 'Arrows', weight: 8, ammo: 2, rarity: 'common' },
            { id: 'homing', name: 'Homing Missiles', weight: 8, ammo: 2, rarity: 'common' },
            { id: 'mortar', name: 'Mortar Shells', weight: 8, ammo: 3, rarity: 'common' },
            { id: 'dynamite', name: 'Dynamite', weight: 8, ammo: 1, rarity: 'uncommon' },
            { id: 'bat', name: 'Baseball Bat', weight: 6, ammo: 1, rarity: 'uncommon' },
            { id: 'sheep', name: 'Sheep', weight: 6, ammo: 1, rarity: 'uncommon' },
            { id: 'kamikaze', name: 'Kamikaze', weight: 4, ammo: 1, rarity: 'uncommon' },
            { id: 'airstrike', name: 'Air Strike', weight: 5, ammo: 1, rarity: 'rare' },
            { id: 'napalmstrike', name: 'Napalm Strike', weight: 4, ammo: 1, rarity: 'rare' },
            { id: 'minestrike', name: 'Mine Strike', weight: 3, ammo: 1, rarity: 'rare' },
            { id: 'minigun', name: 'Minigun', weight: 3, ammo: 1, rarity: 'rare' },
            { id: 'banana', name: 'Banana Bomb', weight: 3, ammo: 1, rarity: 'legendary' },
            { id: 'holygrenade', name: 'Holy Hand Grenade', weight: 2, ammo: 1, rarity: 'legendary' },
            { id: 'armageddon', name: 'Armageddon', weight: 1, ammo: 1, rarity: 'legendary' }
        ];

        // Utility crates: tools and one-turn team buffs
        this.utilityLootTable = [
            { id: 'rope', name: 'Ninja Ropes', weight: 18, ammo: 3, rarity: 'common' },
            { id: 'girder', name: 'Girders', weight: 16, ammo: 2, rarity: 'common' },
            { id: 'parachute', name: 'Parachute', weight: 14, ammo: 1, rarity: 'common' },
            { id: 'blowtorch', name: 'Blowtorch', weight: 12, ammo: 1, rarity: 'common' },
            { id: 'drill', name: 'Pneumatic Drill', weight: 12, ammo: 1, rarity: 'common' },
            { id: 'teleport', name: 'Teleport', weight: 10, ammo: 1, rarity: 'uncommon' },
            { id: 'buff_doubledamage', name: 'Double Damage', weight: 6, buff: 'doubleDamage', rarity: 'rare' },
            { id: 'buff_lowgravity', name: 'Low Gravity', weight: 6, buff: 'lowGravity', rarity: 'rare' },
            { id: 'buff_fastwalk', name: 'Fast Walk', weight: 6, buff: 'fastWalk', rarity: 'rare' }
        ];

        // Rarity colors for visual effects
        this.rarityColors = {
            common: '#4ade80',      // Green
            uncommon: '#60a5fa',    // Blue
            rare: '#a78bfa',        // Purple
            legendary: '#fbbf24'    // Gold
        };
    }

    /**
     * Loot RNG: the game's hostRandom side stream — seeded from the match
     * seed, so every client and every replay rolls the same crates, but kept
     * apart from the shared seededRandom stream that drives wind and weapon
     * spread.
     */
    random() {
        return this.game.hostRandom ? this.game.hostRandom() : Math.random();
    }

    /**
     * Select an item from a weighted loot table
     */
    selectFromLootTable(lootTable) {
        const totalWeight = lootTable.reduce((sum, item) => sum + item.weight, 0);
        let roll = this.random() * totalWeight;

        for (const item of lootTable) {
            roll -= item.weight;
            if (roll <= 0) {
                return item;
            }
        }

        // Fallback to last item
        return lootTable[lootTable.length - 1];
    }

    /**
     * Select a category (health, weapon or utility)
     */
    selectCategory() {
        const weights = this.categoryWeights;
        const totalWeight = weights.health + weights.weapon + weights.utility;
        let roll = this.random() * totalWeight;

        if ((roll -= weights.health) < 0) return 'health';
        if ((roll -= weights.weapon) < 0) return 'weapon';
        return 'utility';
    }

    /**
     * Get the loot table for a category
     */
    getLootTable(category) {
        if (category === 'health') return this.healthLootTable;
        if (category === 'utility') return this.utilityLootTable;
        return this.weaponLootTable;
    }

    /**
     * Check if a crate should spawn at turn start
     * Called at the beginning of each turn
     */
    onTurnStart() {
        // Check if we've hit max crates
        if (this.crates.length >= this.maxCratesOnMap) {
            return null;
        }

        // Roll for spawn chance
        if (this.random() > this.crateDropChance) {
            return null; // No spawn this turn
        }

        // Determine category
        const category = this.selectCategory();

        // Select specific item from that category
        const item = this.selectFromLootTable(this.getLootTable(category));

        // Find spawn position
        const position = this.findSpawnPosition();
        if (!position) {
            return null; // No valid position found
        }

        // Create the crate
        const crate = this.createCrate(category, item, position.x, position.y);

        log.debug(`📦 Crate spawned: ${item.name} (${item.rarity}) at (${position.x}, ${position.y})`);

        return crate;
    }

    /**
     * WA-style shootable crates: any damage destroys the crate, which blows
     * up with a real blast.
     */
    destroyCrate(crate) {
        if (crate.collected) return;
        crate.collected = true; // update() splices collected crates

        // Wood splinters tinted like the box
        // (cosmetic: Math.random, never the seeded loot stream)
        const boxColors = { health: '#d32f2f', utility: '#1e5f8e', weapon: '#8B4513' };
        for (let i = 0; i < 10; i++) {
            this.game.addParticle({
                type: 'debris',
                x: crate.x,
                y: crate.y,
                vx: (Math.random() - 0.5) * 260,
                vy: -Math.random() * 220 - 40,
                color: Math.random() > 0.4 ? (boxColors[crate.category] || boxColors.weapon) : '#5a3a1a',
                size: 2 + Math.random() * 3,
                lifetime: 0.7 + Math.random() * 0.5,
                time: 0
            });
        }
        this.game.createFloatingText?.(crate.x, crate.y - 30, `💥 ${crate.item.name}`, this.rarityColors[crate.rarity]);

        // The crate's blast goes through the standard impact pipeline
        // (craters, chain damage, mine flinging). A short fuse
        // keeps chain reactions popping in sequence instead of one mega-frame,
        // and stops the blast from recursing inside the impact that killed it.
        const cx = crate.x, cy = crate.y;
        this.game.scheduleDelayedAction(120 + this.random() * 100, () => {
            const blastWeapon = this.game.weaponManager.getSubMunition('crateBlast');
            if (blastWeapon) {
                this.game.handleProjectileImpact({ x: cx, y: cy, weapon: blastWeapon, shooter: null });
            }
        }, { holdsTurn: true });
    }

    /**
     * Blast damage to crates near an explosion.
     */
    damageCrates(x, y, radius) {
        for (const crate of this.crates) {
            if (crate.collected) continue;
            if (Math.hypot(crate.x - x, crate.y - y) < radius + 12) {
                this.destroyCrate(crate);
            }
        }
    }

    /**
     * Serialize crates for multiplayer turn snapshots (network/StateSync.js)
     */
    serializeCrates() {
        return this.crates.map(c => ({
            id: c.id,
            category: c.category,
            itemId: c.item.id,
            x: c.x,
            y: c.y,
            falling: !!c.falling,
            targetY: c.targetY,
            fallSpeed: c.fallSpeed || 0,
            parachuteOpen: !!c.parachuteOpen
        }));
    }

    /**
     * Rebuild the crate list from a host snapshot
     */
    applyCrateSync(crates) {
        if (!Array.isArray(crates)) return;
        this.crates = [];
        for (const cd of crates) {
            const item = this.getLootTable(cd.category).find(i => i.id === cd.itemId);
            if (!item) continue;
            const crate = this.createCrate(cd.category, item, cd.x, cd.y, cd.id);
            // Place exactly where the host has it (createCrate starts crates
            // high up for the parachute-drop animation)
            crate.y = cd.y;
            crate.targetY = cd.targetY ?? cd.y;
            crate.falling = !!cd.falling;
            crate.fallSpeed = cd.fallSpeed || 0;
            crate.parachuteOpen = !!cd.parachuteOpen;
            this.nextCrateId = Math.max(this.nextCrateId, (cd.id || 0) + 1);
        }
    }

    /**
     * Find a valid spawn position for a crate
     */
    findSpawnPosition() {
        const margin = 100;
        const maxAttempts = 50;

        for (let i = 0; i < maxAttempts; i++) {
            // Random X within map bounds
            const x = margin + this.random() * (this.game.worldWidth - margin * 2);

            // Find ground Y using terrain raycast
            const groundY = this.game.terrain.findGroundY(x);

            if (groundY === null || groundY < 50 || groundY > this.game.worldHeight - 100 ||
                groundY >= (this.game.waterLevel ?? Infinity) - 20) {
                continue; // Invalid position (no ground, or under the water)
            }

            // Check not too close to any koala
            let tooCloseToKoala = false;
            for (const team of this.game.teams) {
                for (const koala of team.koalas) {
                    if (!koala.isAlive) continue;
                    const dist = Math.hypot(x - koala.x, groundY - koala.y);
                    if (dist < 80) {
                        tooCloseToKoala = true;
                        break;
                    }
                }
                if (tooCloseToKoala) break;
            }

            if (tooCloseToKoala) continue;

            // Check not too close to other crates
            let tooCloseToCrate = false;
            for (const crate of this.crates) {
                const dist = Math.hypot(x - crate.x, groundY - crate.y);
                if (dist < 60) {
                    tooCloseToCrate = true;
                    break;
                }
            }

            if (tooCloseToCrate) continue;

            // Valid position found!
            return { x, y: groundY - 20 }; // Slightly above ground
        }

        return null; // No valid position found
    }

    /**
     * Create a crate object
     */
    createCrate(category, item, x, y, id = null) {
        const crate = {
            id: id ?? this.nextCrateId++,
            category,
            item,
            x,
            y: y - 200, // Start above and parachute down
            spawnY: y - 200,
            targetY: y,
            falling: true,
            fallSpeed: 0,
            parachuteOpen: true,
            collected: false,
            glowColor: this.rarityColors[item.rarity],
            rarity: item.rarity,
            bobOffset: Math.random() * Math.PI * 2, // For idle animation (cosmetic)
            lifetime: 0
        };

        this.crates.push(crate);
        return crate;
    }

    /**
     * Update all crates
     */
    update(dt) {
        for (let i = this.crates.length - 1; i >= 0; i--) {
            const crate = this.crates[i];
            crate.lifetime += dt;

            // Falling animation
            if (crate.falling) {
                if (crate.parachuteOpen) {
                    // Slow parachute descent
                    crate.fallSpeed = 60; // pixels per second
                } else {
                    // Fast fall
                    crate.fallSpeed += 400 * dt;
                }

                crate.y += crate.fallSpeed * dt;

                // Check if landed
                if (crate.y >= crate.targetY) {
                    // Check if ground actually exists under targetY
                    if (this.game.terrain.checkCollision(crate.x, crate.targetY + 20)) {
                        crate.y = crate.targetY;
                        crate.falling = false;
                        crate.parachuteOpen = false;
                        this.game.audioManager.playSample?.('crate_drop', { volume: 0.5 });
                    } else {
                        // Ground destroyed! Recalculate next ground level
                        const groundY = this.game.terrain.getGroundBelow(crate.x, crate.y);
                        crate.targetY = groundY - 20;
                        crate.parachuteOpen = false;
                    }
                }
            } else {
                // Check if terrain below was destroyed
                if (!this.game.terrain.checkCollision(crate.x, crate.y + 20) &&
                    !this.game.terrain.checkCollision(crate.x, crate.y + 25)) {
                    
                    crate.falling = true;
                    crate.fallSpeed = 0;
                    crate.parachuteOpen = false;
                    
                    const groundY = this.game.terrain.getGroundBelow(crate.x, crate.y);
                    crate.targetY = groundY - 20;
                }
            }

            // Sank into the water (dropped over the sea, or the ground under
            // it was blown away): gone, so it can't block future drops
            if (!crate.collected && crate.y > (this.game.waterLevel ?? Infinity)) {
                crate.collected = true;
                this.game.createSplash?.(crate.x, this.game.waterLevel);
            }

            // Check collection by any koala using spatial grid
            if (!crate.falling && !crate.collected) {
                const collectionRadius = 30;
                let collector = null;
                this.game.spatialGrid.forEachInRadius(crate.x, crate.y, collectionRadius, entity => {
                    // A koala already at 0 HP / mid-death can't grab it
                    if (entity.isAlive && entity.health > 0 && !entity.isDying) { collector = entity; return true; }
                    return false;
                });
                if (collector) {
                    const team = collector.team || this.game.teams.find(t => t.koalas.includes(collector));
                    if (team) this.collectCrate(crate, collector, team);
                }
            }

            // Remove collected crates
            if (crate.collected) {
                this.crates.splice(i, 1);
            }
        }
    }

    /**
     * Collect a crate
     */
    collectCrate(crate, koala, team) {
        crate.collected = true;
        this.game.stats?.onCrate(team);

        // Play collection sound
        this.game.audioManager.playPowerup?.();

        if (crate.category === 'health') {
            // Heal the koala
            const healAmount = crate.item.healAmount;
            const oldHealth = koala.health;
            // Health crates can overheal past max — grabbing HP at full health
            // pushes you above 100 (or the scheme's starting cap).
            koala.health = koala.health + healAmount;
            const actualHeal = koala.health - oldHealth;

            log.debug(`❤️ ${koala.name} collected ${crate.item.name}: +${actualHeal} HP`);

            // Create floating text
            this.game.createFloatingText?.(crate.x, crate.y - 30, `+${actualHeal}`, '#4ade80');

        } else if (crate.item.buff) {
            // Utility buff: lasts until the collecting team's turn ends
            team.buffs = team.buffs || {};
            team.buffs[crate.item.buff] = true;

            log.debug(`✨ ${team.name} collected ${crate.item.name} buff`);
            this.game.createFloatingText?.(crate.x, crate.y - 30, crate.item.name + '!', this.rarityColors[crate.rarity]);

        } else {
            // Give weapon ammo to the COLLECTOR's team inventory
            // (weaponManager.weapons points at whichever team's turn it is,
            // which is not necessarily the team that walked into the crate)
            const weapon = team.weapons?.[crate.item.id];
            if (weapon) {
                weapon.ammo = (weapon.ammo === Infinity ? Infinity : (weapon.ammo || 0) + crate.item.ammo);
                log.debug(`💣 ${team.name} collected ${crate.item.name}: +${crate.item.ammo} ${weapon.name}`);

                // Refresh the weapon bar if the collector's inventory is the active one
                if (this.game.weaponManager.weapons === team.weapons) {
                    this.game.updateWeaponUI();
                }

                // Create floating text
                this.game.createFloatingText?.(crate.x, crate.y - 30, `+${crate.item.ammo} ${weapon.name}`, this.rarityColors[crate.rarity]);
            }
        }

        // Create collection particles
        this.createCollectionParticles(crate);

        // Update team health display
        this.game.updateTeamHealth();
    }

    /**
     * Create particles when crate is collected
     */
    createCollectionParticles(crate) {
        for (let i = 0; i < 10; i++) {
            this.game.addParticle({
                type: 'spark',
                x: crate.x,
                y: crate.y,
                vx: (Math.random() - 0.5) * 200,
                vy: (Math.random() - 0.5) * 200 - 50,
                color: crate.glowColor,
                lifetime: 0.5 + Math.random() * 0.5,
                time: 0,
                size: 3 + Math.random() * 3
            });
        }
    }

    /**
     * Render all crates
     */
    render(ctx, view = null) {
        for (const crate of this.crates) {
            // Off-screen crates (with parachute headroom) aren't drawn
            if (view && (crate.x < view.left - 40 || crate.x > view.right + 40 ||
                crate.y < view.top - 80 || crate.y > view.bottom + 40)) continue;
            this.renderCrate(ctx, crate);
        }
    }

    /**
     * Render a single crate
     */
    renderCrate(ctx, crate) {
        const x = crate.x;
        const y = crate.y;

        // Bob animation when landed
        const bobY = crate.falling ? 0 : Math.sin(crate.lifetime * 2 + crate.bobOffset) * 3;

        ctx.save();
        ctx.translate(x, y + bobY);

        // Parachute (if falling)
        if (crate.parachuteOpen && crate.falling) {
            ctx.fillStyle = '#f0f0f0';
            ctx.beginPath();
            ctx.arc(0, -40, 25, Math.PI, 0);
            ctx.fill();

            // Parachute strings
            ctx.strokeStyle = '#888';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(-20, -30);
            ctx.lineTo(-8, -5);
            ctx.moveTo(20, -30);
            ctx.lineTo(8, -5);
            ctx.moveTo(0, -40);
            ctx.lineTo(0, -5);
            ctx.stroke();
        }

        // Crate box (red = health, blue = utility, brown = weapon)
        const size = 24;
        const boxColors = { health: '#d32f2f', utility: '#1e5f8e', weapon: '#8B4513' };
        ctx.fillStyle = boxColors[crate.category] || boxColors.weapon;
        // Glow: blurred shadow on the box fill only (shadowBlur on every
        // draw call of the crate was the expensive part)
        ctx.shadowColor = crate.glowColor;
        ctx.shadowBlur = 15 + Math.sin(crate.lifetime * 4) * 5;
        ctx.fillRect(-size / 2, -size / 2, size, size);
        ctx.shadowBlur = 0;

        // Crate border
        ctx.strokeStyle = '#000';
        ctx.lineWidth = 2;
        ctx.strokeRect(-size / 2, -size / 2, size, size);

        // Cross pattern or icon
        ctx.fillStyle = '#fff';
        if (crate.category === 'health') {
            // Medical cross
            ctx.fillRect(-3, -8, 6, 16);
            ctx.fillRect(-8, -3, 16, 6);
        } else if (crate.category === 'utility') {
            // Wrench-ish icon: diagonal bar with a hook
            ctx.save();
            ctx.rotate(Math.PI / 4);
            ctx.fillRect(-2, -8, 4, 14);
            ctx.beginPath();
            ctx.arc(0, -8, 4, Math.PI * 0.2, Math.PI * 1.8);
            ctx.fill();
            ctx.restore();
        } else {
            // Weapon icon (simple bomb)
            ctx.beginPath();
            ctx.arc(0, 2, 6, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillRect(-1, -8, 2, 6);
        }

        // Rarity indicator (corner badge)
        ctx.fillStyle = crate.glowColor;
        ctx.beginPath();
        ctx.moveTo(size / 2 - 2, -size / 2);
        ctx.lineTo(size / 2, -size / 2);
        ctx.lineTo(size / 2, -size / 2 + 8);
        ctx.closePath();
        ctx.fill();

        ctx.restore();
    }

    /**
     * Reset all crates (for game restart)
     */
    reset() {
        this.crates = [];
        this.nextCrateId = 1;
    }
}
