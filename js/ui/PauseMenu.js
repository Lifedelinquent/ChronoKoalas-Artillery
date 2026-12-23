/**
 * PauseMenu - the in-match menu (⏸ button, or Esc when there is nothing to
 * cancel): resume, restart, settings, controls, leave.
 *
 * A local match really pauses. An online match can't stop for one player,
 * so there the menu is only an overlay and the match runs on behind it.
 */

export class PauseMenu {
    /**
     * @param {Object} on - { restart, settings, controls, leave } callbacks
     */
    constructor(on) {
        this.on = on;
        this.game = null;
        this.root = document.getElementById('pause-menu');
        this.button = document.getElementById('btn-pause');
        this.button?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.button.blur(); // Space must not press it again
            this.toggle();
        });
        // A click on the dimmed backdrop resumes
        this.root?.addEventListener('click', (e) => {
            if (e.target === this.root) this.close();
        });
    }

    attach(game) {
        this.detach();
        this.game = game;
        // A replay has its own bar with pause and exit
        this.button?.classList.toggle('hidden', !!game.isReplay);
    }

    detach() {
        this.root?.classList.add('hidden');
        this.game = null;
    }

    isOpen() {
        return !!this.root && !this.root.classList.contains('hidden');
    }

    toggle() {
        if (this.isOpen()) this.close();
        else this.open();
    }

    open() {
        const game = this.game;
        if (!this.root || !game || game.isGameOver || game.isReplay) return;
        // Keys held right now would never see their release behind the menu
        game.inputManager.releaseAllHeld();
        game.inputManager.closeWeaponMenu();
        if (!game.net) game.isPaused = true;
        this.render(!!game.net);
        this.root.classList.remove('hidden');
        this.root.querySelector('button')?.focus({ preventScroll: true });
    }

    close() {
        if (!this.isOpen()) return;
        this.root.classList.add('hidden');
        // (An online match pauses only for connection trouble: not ours to lift)
        if (this.game && !this.game.net) this.game.isPaused = false;
    }

    render(online) {
        const card = document.createElement('div');
        card.className = 'pause-card';
        const title = document.createElement('h2');
        title.textContent = online ? 'Menu' : 'Paused';
        card.appendChild(title);
        if (online) {
            const note = document.createElement('p');
            note.className = 'pause-note';
            note.textContent = 'The match keeps running while this is open.';
            card.appendChild(note);
        }

        const add = (label, cls, fn) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `menu-btn ${cls} small`;
            b.textContent = label;
            b.addEventListener('click', () => fn(b));
            card.appendChild(b);
        };
        /** First click asks, second click does it. */
        const sure = (question, fn) => (b) => {
            if (b.dataset.armed) return fn();
            b.dataset.armed = '1';
            b.textContent = question;
        };

        add('▶ Resume', 'primary', () => this.close());
        if (!online) {
            add('🔁 Restart match', 'secondary', sure('Restart from the beginning?', () => {
                this.close();
                this.on.restart();
            }));
        }
        add('⚙️ Settings', 'tertiary', () => this.on.settings());
        add('⌨️ Controls', 'tertiary', () => this.on.controls());
        add('🚪 Leave match', 'danger', sure(online ? 'Forfeit and leave?' : 'Leave this match?', () => {
            this.close();
            this.on.leave();
        }));

        this.root.replaceChildren(card);
    }
}
