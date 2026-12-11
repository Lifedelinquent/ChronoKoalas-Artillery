/**
 * EventEmitter - Simple pub/sub implementation
 */

export class EventEmitter {
    constructor() {
        this.events = {};
    }

    /**
     * Subscribe to an event
     */
    on(event, callback) {
        if (!this.events[event]) {
            this.events[event] = [];
        }
        this.events[event].push(callback);

        // Return unsubscribe function
        return () => this.off(event, callback);
    }

    /**
     * Unsubscribe from an event. Also removes a listener added with once(),
     * when given the original callback.
     */
    off(event, callback) {
        if (!this.events[event]) return;

        this.events[event] = this.events[event].filter(cb => cb !== callback && cb._original !== callback);
    }

    /**
     * Emit an event. Iterates a snapshot so listeners that subscribe or
     * unsubscribe (once() does) don't disturb this dispatch.
     */
    emit(event, data) {
        const list = this.events[event];
        if (!list || list.length === 0) return;

        for (const callback of list.slice()) {
            callback(data);
        }
    }

    /**
     * Subscribe to an event once
     */
    once(event, callback) {
        const wrapper = (data) => {
            this.off(event, wrapper);
            callback(data);
        };
        wrapper._original = callback;
        return this.on(event, wrapper);
    }
}
