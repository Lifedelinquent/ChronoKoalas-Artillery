/**
 * Menu Manager - Handles UI screens and transitions
 */

import { safeImageUrl } from '../utils/Sanitize.js';
import { MapManager } from '../utils/MapManager.js';
import { globalAudioManager } from '../engine/AudioManager.js';
import { SchemeEditor } from './SchemeEditor.js';
import { getPresetSchemes, loadCustomSchemes, sanitizeScheme } from '../utils/GameScheme.js';
import { TEAM_COLORS, TEAM_COLOR_LABELS, nextTeamColor } from '../utils/TeamColors.js';
import { log } from '../utils/Logger.js';

export class MenuManager {
    constructor() {
        // Game-scheme editor modal + the scheme currently picked in the
        // map-selection modal (survives reopening the modal)
        this.schemeEditor = new SchemeEditor();
        this.selectedScheme = sanitizeScheme(null); // Classic defaults

        this.screens = {
            menu: document.getElementById('menu-screen'),
            lobby: document.getElementById('lobby-screen'),
            game: document.getElementById('game-screen'),
            gameover: document.getElementById('gameover-screen'),
            editor: document.getElementById('editor-screen'),
            mapSelect: document.getElementById('map-select-modal'),
            mapName: document.getElementById('map-name-modal')
        };

        this.currentScreen = 'menu';
        this.players = [];

        // FSM Definition for UI state
        this.validTransitions = {
            menu: ['lobby', 'game', 'editor'],
            lobby: ['menu', 'game'],
            game: ['gameover', 'menu', 'lobby'],
            gameover: ['menu', 'lobby', 'game'],
            editor: ['menu', 'game']
        };
    }

    /**
     * Show a specific screen with FSM validation
     */
    showScreen(screenId) {
        const id = screenId.replace('-screen', '');

        // FSM Validation
        if (this.currentScreen && this.validTransitions[this.currentScreen] &&
            !this.validTransitions[this.currentScreen].includes(id) &&
            this.currentScreen !== id) {
            console.warn(`[FSM Blocked] Invalid transition: ${this.currentScreen} -> ${id}`);
            // Return to enforce strict FSM transitions (un-comment next line to enforce)
            // return; 
        }

        // Execute Exit Action
        this.onScreenExit(this.currentScreen);

        // Remove .active from all main screens
        for (const key of ['menu', 'lobby', 'game', 'gameover', 'editor']) {
            if (this.screens[key]) {
                this.screens[key].classList.remove('active');
            }
        }

        // Add .active to target screen
        if (this.screens[id]) {
            this.screens[id].classList.add('active');

            log.debug(`[FSM] State changed: ${this.currentScreen} -> ${id}`);
            this.currentScreen = id;

            // Execute Entry Action
            this.onScreenEnter(id);
        }
    }

    /**
     * Handle actions when exiting a screen
     */
    onScreenExit(screenId) {
        // Cleanup logic for specific screens
        switch (screenId) {
            case 'lobby':
                // Stop any lobby timers/intervals if they existed
                break;
            case 'game':
                // Hide any persisting game UI
                break;
        }
    }

    /**
     * Handle actions when entering a screen
     */
    onScreenEnter(screenId) {
        // Play theme music depending on screen
        if (screenId === 'menu' || screenId === 'lobby') {
            globalAudioManager.playTheme('menu');
        } else if (screenId === 'game') {
            globalAudioManager.playTheme('battle');
        }

        // Setup logic for specific screens
        switch (screenId) {
            case 'menu':
                // Reset panels
                const joinPanel = document.getElementById('join-panel');
                const hostPanel = document.getElementById('host-panel');
                const menuBtns = document.querySelector('.menu-buttons');
                const roomCode = document.getElementById('room-code-input');

                if (joinPanel) joinPanel.classList.add('hidden');
                if (hostPanel) hostPanel.classList.add('hidden');
                if (menuBtns) menuBtns.classList.remove('hidden');
                if (roomCode) roomCode.value = '';
                break;
        }
    }

    /**
     * Show main menu
     */
    showMenu() {
        this.showScreen('menu');
    }

    /**
     * Show lobby screen
     */
    showLobby(roomCode, isHost) {
        this.showScreen('lobby');

        // Update room code display
        document.getElementById('room-code-display').textContent = roomCode;

        // Show/hide host controls
        const hostControls = document.getElementById('host-controls');
        if (hostControls) {
            hostControls.classList.toggle('hidden', !isHost);
        }

        // Clear player list until the first roster update lands
        const list = document.getElementById('lobby-player-list');
        if (list) list.innerHTML = '';
        this.players = [];

        // Reset ready button
        const btnReady = document.getElementById('btn-ready');
        if (btnReady) {
            btnReady.textContent = 'Ready!';
            btnReady.classList.remove('success');
        }
    }

    /**
     * Render the lobby roster: up to 4 players, each with a clickable colour
     * chip (own row only — clicking cycles your colour). Players sharing a
     * colour are allies, so this is also the team picker.
     * main.js sets this.onColorCycle to push the change to the network.
     */
    renderLobbyRoster(roster, mySlot, isHost) {
        const list = document.getElementById('lobby-player-list');
        if (!list) return;

        this.players = roster;
        list.innerHTML = '';

        const players = roster.filter(p => !p.spectator);
        const spectators = roster.filter(p => p.spectator);

        for (const p of players) {
            const row = document.createElement('div');
            row.className = 'lobby-player' +
                (p.ready ? ' ready' : '') +
                (p.connected === false ? ' disconnected' : '');

            const chip = document.createElement('button');
            chip.className = 'team-chip';
            chip.style.background = TEAM_COLORS[p.color] || '#888';
            chip.title = p.slot === mySlot
                ? 'Click to change your team colour (same colour = allies)'
                : `${TEAM_COLOR_LABELS[p.color] || p.color} team`;
            if (p.slot === mySlot) {
                chip.classList.add('own');
                chip.addEventListener('click', () => {
                    if (this.onColorCycle) this.onColorCycle(nextTeamColor(p.color));
                });
            } else {
                chip.disabled = true;
            }

            const name = document.createElement('span');
            name.className = 'player-name';
            name.textContent = `🐨 ${p.name}` +
                (p.slot === 0 ? ' 👑' : '') +
                (p.slot === mySlot ? ' (You)' : '');
            if (p.style?.name) {
                const team = document.createElement('small');
                team.className = 'player-team';
                team.textContent = p.style.name;
                name.appendChild(team);
            }

            const status = document.createElement('span');
            status.className = 'player-status';
            status.textContent = p.connected === false ? '⚡ reconnecting…' : (p.ready ? '✓ Ready' : 'Not ready');

            row.appendChild(chip);
            row.appendChild(name);
            row.appendChild(status);
            list.appendChild(row);
        }

        // Empty seats
        for (let i = players.length; i < 4; i++) {
            const row = document.createElement('div');
            row.className = 'lobby-player empty';
            row.textContent = 'Waiting for player…';
            list.appendChild(row);
        }

        if (spectators.length > 0) {
            const row = document.createElement('div');
            row.className = 'lobby-spectators';
            row.textContent = '👀 Watching: ' + spectators
                .map(s => s.name + (s.slot === mySlot ? ' (You)' : '')).join(', ');
            list.appendChild(row);
        }

        if (isHost) this.updateStartButton(roster);
    }

    /**
     * Update start button state (host only). Needs 2+ connected players, all
     * ready, and at least two different colours (someone to fight against).
     */
    updateStartButton(roster = this.players) {
        const btn = document.getElementById('btn-start-game');
        if (!btn) return;

        const connected = roster.filter(p => p.connected !== false && !p.spectator);
        const readyCount = connected.filter(p => p.ready).length;
        const colorCount = new Set(connected.map(p => p.color)).size;
        const canStart = connected.length >= 2 && readyCount === connected.length && colorCount >= 2;

        log.debug(`🎮 Start button check: ${readyCount}/${connected.length} ready, ${colorCount} colours, canStart: ${canStart}`);

        btn.disabled = !canStart;

        if (connected.length < 2) {
            btn.textContent = 'Waiting for players...';
        } else if (readyCount < connected.length) {
            btn.textContent = `Waiting (${readyCount}/${connected.length} ready)`;
        } else if (colorCount < 2) {
            btn.textContent = 'Pick at least 2 team colours';
        } else {
            btn.textContent = 'Start Game';
        }
    }

    /**
     * Show game over screen
     */
    showGameOver(result) {
        this.showScreen('gameover');

        const winnerText = document.getElementById('winner-text');
        if (winnerText) {
            if (result.winner) {
                winnerText.textContent = `🏆 ${result.winner.name} Wins!`;
                winnerText.style.color = result.winner.color;
                globalAudioManager.playTheme(result.lost ? 'defeat' : 'victory');
            } else {
                winnerText.textContent = '🤝 Draw!';
                winnerText.style.color = '#f1c40f';
                globalAudioManager.playTheme('defeat');
            }
        }

        this.renderMatchStats(result.stats);
    }

    /**
     * End-of-match table (one row per team) and the awards ribbon.
     */
    renderMatchStats(stats) {
        const awardsEl = document.getElementById('match-awards');
        const tableEl = document.getElementById('match-stats-table');
        if (!awardsEl || !tableEl) return;
        awardsEl.innerHTML = '';
        tableEl.innerHTML = '';
        if (!stats?.teams) return;

        for (const a of stats.awards || []) {
            const card = document.createElement('div');
            card.className = 'award';
            const icon = document.createElement('span');
            icon.className = 'award-icon';
            icon.textContent = a.icon;
            const text = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = a.title;
            const who = document.createElement('span');
            who.className = 'award-team';
            who.textContent = a.team;
            if (a.color) who.style.color = a.color;
            const detail = document.createElement('small');
            detail.textContent = a.text;
            text.append(title, who, detail);
            card.append(icon, text);
            awardsEl.appendChild(card);
        }

        const cols = [
            ['Team', null], ['Damage', 'damageDealt'], ['Kills', 'kills'], ['Lost', 'deaths'],
            ['Shots', 'shots'], ['Accuracy', 'accuracy'], ['Friendly fire', 'friendlyDamage'], ['Crates', 'crates']
        ];
        const thead = document.createElement('tr');
        for (const [label] of cols) {
            const th = document.createElement('th');
            th.textContent = label;
            thead.appendChild(th);
        }
        tableEl.appendChild(thead);
        const rows = [...stats.teams].sort((a, b) => (b.alive - a.alive) || (b.damageDealt - a.damageDealt));
        for (const t of rows) {
            const tr = document.createElement('tr');
            if (!t.alive) tr.className = 'eliminated';
            for (const [, key] of cols) {
                const td = document.createElement('td');
                if (!key) {
                    td.textContent = t.name;
                    td.style.color = t.color;
                    td.className = 'team-cell';
                } else if (key === 'accuracy') {
                    td.textContent = t.shots ? `${t.accuracy}%` : '—';
                } else {
                    td.textContent = Math.round(t[key] || 0);
                }
                tr.appendChild(td);
            }
            tableEl.appendChild(tr);
        }
    }

    /**
     * Show map selection modal
     */
    showMapSelection(maps, callback) {
        const modal = this.screens.mapSelect;
        const list = document.getElementById('map-list');
        modal.classList.remove('hidden');

        // Track selected map
        let selectedMapId = 'default';

        // ---- Game scheme picker (presets + saved customs + Customize) ----
        this.refreshSchemeSelect();

        const schemeSelect = document.getElementById('scheme-select');
        if (schemeSelect) {
            schemeSelect.onchange = () => {
                const found = this.findSchemeByName(schemeSelect.value);
                if (found) {
                    this.selectedScheme = sanitizeScheme(found);
                    this.updateSchemeSummary();
                }
            };
        }

        const btnSchemeEdit = document.getElementById('btn-scheme-edit');
        if (btnSchemeEdit) {
            btnSchemeEdit.onclick = () => {
                this.schemeEditor.open(
                    this.selectedScheme,
                    (scheme) => {
                        // Applied from the editor: becomes the active scheme
                        this.selectedScheme = scheme;
                        this.refreshSchemeSelect();
                        this.updateSchemeSummary();
                    },
                    () => this.refreshSchemeSelect()
                );
            };
        }

        // Function to render the map list. Renders can overlap (initial
        // render + a delete): only the newest one may touch the DOM, and the
        // selected map is kept by name across re-renders.
        let renderToken = 0;
        const renderMapList = async () => {
            const token = ++renderToken;
            const selectedName = list.querySelector('.map-card.selected')?.dataset.mapName ?? null;

            // Get fresh map list from storage
            const currentMaps = await MapManager.getAllMaps();
            if (token !== renderToken) return;

            // Update the maps array reference
            maps.length = 0;
            currentMaps.forEach(m => maps.push(m));

            // Clear existing custom maps (keep default)
            const defaultCard = list.querySelector('[data-map-id="default"]');
            list.innerHTML = '';
            if (defaultCard) {
                list.appendChild(defaultCard);
            }

            // Populate custom maps. Built from DOM nodes (names and images
            // come from imported files: never interpolated into HTML/CSS).
            let reselected = false;
            currentMaps.forEach((map, index) => {
                const card = document.createElement('div');
                card.className = 'map-card';
                card.dataset.mapId = index;
                card.dataset.mapName = String(map.name ?? '');

                const preview = document.createElement('div');
                preview.className = 'map-preview';
                const url = safeImageUrl(map.thumbnail) || safeImageUrl(map.terrain);
                if (url) preview.style.backgroundImage = `url("${url}")`;
                const name = document.createElement('span');
                name.className = 'map-name';
                name.textContent = String(map.name ?? '');
                const del = document.createElement('button');
                del.className = 'map-delete-btn';
                del.dataset.mapName = String(map.name ?? '');
                del.title = 'Delete Map';
                del.textContent = '🗑️';
                card.append(preview, name, del);

                if (selectedName !== null && card.dataset.mapName === selectedName) {
                    card.classList.add('selected');
                    reselected = true;
                }
                list.appendChild(card);

                // Older saved maps have no small preview yet: make one once
                if (!map.thumbnail) {
                    MapManager.makeThumbnail(map.terrain).then(thumb => {
                        if (!thumb) return;
                        map.thumbnail = thumb;
                        preview.style.backgroundImage = `url("${thumb}")`;
                        MapManager.saveMap(map).catch(() => {});
                    });
                }
            });
            // The selected map was deleted: fall back to the default map
            if (selectedName !== null && !reselected) {
                list.querySelector('[data-map-id="default"]')?.classList.add('selected');
            }
        };

        // Initial render
        renderMapList();

        // Track the map pending deletion
        let pendingDeleteMapName = null;

        // Get the delete confirmation modal elements
        const deleteModal = document.getElementById('delete-confirm-modal');
        const deleteMapNameEl = document.getElementById('delete-map-name');
        const btnDeleteCancel = document.getElementById('btn-delete-cancel');
        const btnDeleteConfirm = document.getElementById('btn-delete-confirm');

        // Show delete confirmation modal
        const showDeleteConfirm = (mapName) => {
            pendingDeleteMapName = mapName;
            deleteMapNameEl.textContent = `"${mapName}"`;
            deleteModal.classList.remove('hidden');
        };

        // Hide delete confirmation modal
        const hideDeleteConfirm = () => {
            deleteModal.classList.add('hidden');
            pendingDeleteMapName = null;
        };

        // Cancel delete button
        btnDeleteCancel.onclick = () => {
            hideDeleteConfirm();
        };

        // Confirm delete button
        btnDeleteConfirm.onclick = async () => {
            if (pendingDeleteMapName) {
                await MapManager.deleteMap(pendingDeleteMapName);
                await renderMapList();
            }
            hideDeleteConfirm();
        };

        // Use event delegation for all clicks on the list
        list.onclick = (e) => {
            // Check if a delete button was clicked
            const deleteBtn = e.target.closest('.map-delete-btn');
            if (deleteBtn) {
                e.stopPropagation();
                e.preventDefault();

                const mapName = deleteBtn.dataset.mapName;
                if (mapName) {
                    showDeleteConfirm(mapName);
                }
                return;
            }

            // Check if a card was clicked (for selection)
            const card = e.target.closest('.map-card');
            if (card) {
                // Deselect all - use getElementsByClassName (faster than querySelectorAll)
                const cards = list.getElementsByClassName('map-card');
                for (let i = 0; i < cards.length; i++) {
                    cards[i].classList.remove('selected');
                }
                // Select this one
                card.classList.add('selected');
                selectedMapId = card.dataset.mapId;
            }
        };

        // Button handlers
        document.getElementById('btn-map-select-cancel').onclick = () => {
            modal.classList.add('hidden');
            hideDeleteConfirm(); // Also close delete modal if open
        };

        document.getElementById('btn-map-select-confirm').onclick = () => {
            modal.classList.add('hidden');
            hideDeleteConfirm(); // Also close delete modal if open
            const selectedCard = list.querySelector('.map-card.selected');
            callback(selectedCard ? selectedCard.dataset.mapId : 'default', sanitizeScheme(this.selectedScheme));
        };
    }

    /**
     * Look up a scheme by name across built-in presets and saved customs.
     */
    findSchemeByName(name) {
        return getPresetSchemes().find(s => s.name === name) ||
            loadCustomSchemes().find(s => s.name === name) ||
            (this.selectedScheme?.name === name ? this.selectedScheme : null);
    }

    /**
     * Rebuild the scheme dropdown in the map-selection modal: built-in
     * presets, saved custom schemes, and (if needed) the transient scheme
     * currently configured in the editor but not saved.
     */
    refreshSchemeSelect() {
        const select = document.getElementById('scheme-select');
        if (!select) return;

        select.innerHTML = '';
        const names = new Set();
        for (const s of getPresetSchemes()) {
            select.appendChild(new Option(s.name, s.name));
            names.add(s.name);
        }
        for (const s of loadCustomSchemes()) {
            if (names.has(s.name)) continue;
            select.appendChild(new Option(`★ ${s.name}`, s.name));
            names.add(s.name);
        }
        // Unsaved scheme applied straight from the editor
        if (this.selectedScheme && !names.has(this.selectedScheme.name)) {
            select.appendChild(new Option(`✎ ${this.selectedScheme.name}`, this.selectedScheme.name));
        }
        select.value = this.selectedScheme?.name || 'Classic';
        this.updateSchemeSummary();
    }

    /**
     * One-line description of the selected scheme under the dropdown.
     */
    updateSchemeSummary() {
        const el = document.getElementById('scheme-summary');
        if (!el || !this.selectedScheme) return;
        const s = this.selectedScheme;
        const sd = s.suddenDeathTime === -1 ? 'SD never' : `SD ${Math.round(s.suddenDeathTime / 60)}min`;
        const parts = [
            `${s.startingHealth} HP`,
            `${s.koalasPerTeam}v${s.koalasPerTeam}`,
            `${s.turnTime}s turns`,
            sd,
            `${Math.round(s.crateDropChance * 100)}% crates`,
            `${s.mineCount} mines`
        ];
        if (s.artilleryMode) parts.push('no walking');
        el.textContent = parts.join(' · ');
    }

    /**
     * Update current scheme name in lobby
     */
    updateLobbySchemeName(name) {
        const el = document.getElementById('current-scheme-name');
        if (el) el.textContent = name;
    }

    /**
     * Update current map name in lobby
     */
    updateLobbyMapName(name) {
        const el = document.getElementById('current-map-name');
        if (el) el.textContent = name;
    }

    /**
     * Show map naming modal
     */
    showMapNaming(callback) {
        const modal = this.screens.mapName;
        const input = document.getElementById('map-name-input');
        const btnSave = document.getElementById('btn-map-name-save');
        const btnCancel = document.getElementById('btn-map-name-cancel');

        modal.classList.remove('hidden');
        input.value = '';
        input.focus();

        btnCancel.onclick = () => {
            modal.classList.add('hidden');
        };

        btnSave.onclick = () => {
            const name = input.value.trim() || 'Untitled Map';
            modal.classList.add('hidden');
            callback(name);
        };

        // Enter key to save
        input.onkeypress = (e) => {
            if (e.key === 'Enter') {
                btnSave.click();
            }
        };
    }
}
