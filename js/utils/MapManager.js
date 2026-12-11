/**
 * Map Manager - Handles saving, loading and listing custom maps
 * Uses IndexedDB for storage (supports hundreds of MB, unlike localStorage's ~5MB limit)
 */

import { log } from './Logger.js';

export class MapManager {
    static DB_NAME = 'koala_artillery_db';
    static STORE_NAME = 'maps';
    static DB_VERSION = 1;
    static LEGACY_STORAGE_KEY = 'koala_artillery_maps';

    static _db = null;

    /**
     * Open (or reuse) the IndexedDB connection
     * @returns {Promise<IDBDatabase>}
     */
    static _getDB() {
        if (this._db) return Promise.resolve(this._db);

        return new Promise((resolve, reject) => {
            let request;
            try {
                request = indexedDB.open(this.DB_NAME, this.DB_VERSION);
            } catch (e) {
                reject(e); // restricted contexts (sandboxed frames, some private modes)
                return;
            }

            request.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(this.STORE_NAME)) {
                    db.createObjectStore(this.STORE_NAME, { keyPath: 'name' });
                }
            };

            request.onsuccess = (e) => {
                const db = e.target.result;
                // Never hand out a connection that has since closed
                db.onclose = () => { if (this._db === db) this._db = null; };
                db.onversionchange = () => { db.close(); if (this._db === db) this._db = null; };
                this._db = db;
                resolve(db);
            };
            request.onblocked = () => reject(new Error('Map database is blocked by another tab'));

            request.onerror = (e) => {
                console.error('IndexedDB open error:', e.target.error);
                reject(e.target.error);
            };
        });
    }

    /**
     * One-time migration: move maps from localStorage to IndexedDB
     * and remove the old key so this never runs again.
     */
    static async migrateFromLocalStorage() {
        let data = null;
        try {
            data = localStorage.getItem(this.LEGACY_STORAGE_KEY);
        } catch (e) {
            return; // storage blocked (privacy settings, sandboxed frame)
        }
        if (!data) return;

        try {
            const maps = JSON.parse(data);
            if (Array.isArray(maps) && maps.length > 0) {
                for (const map of maps) {
                    await this.saveMap(map);
                }
                localStorage.removeItem(this.LEGACY_STORAGE_KEY);
                log.debug(`🗺️ Migrated ${maps.length} map(s) from localStorage → IndexedDB`);
            }
        } catch (e) {
            console.error('Failed to migrate maps from localStorage:', e);
        }
    }

    /**
     * Save a map to IndexedDB (insert or update by name)
     * @param {Object} mapData - The map data to save
     */
    static async saveMap(mapData) {
        try {
            // Small preview for the map picker (the full terrain is ~MBs)
            if (!mapData.thumbnail) {
                mapData = { ...mapData, thumbnail: await this.makeThumbnail(mapData.terrain) };
            }
            const db = await this._getDB();
            // await, so a failed/aborted transaction lands in the catch below
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(this.STORE_NAME, 'readwrite');
                const store = tx.objectStore(this.STORE_NAME);
                store.put(mapData);

                tx.oncomplete = () => {
                    log.debug('🗺️ Map saved:', mapData.name);
                    resolve();
                };
                tx.onerror = (e) => {
                    console.error('Failed to save map:', e.target.error);
                    reject(e.target.error);
                };
                // Quota errors abort the transaction
                tx.onabort = (e) => reject(e.target.error || new Error('Map save aborted'));
            });
        } catch (e) {
            if (this._db && e?.name === 'InvalidStateError') this._db = null;
            console.error('Map save error:', e);
            alert('⚠️ Failed to save map. Storage may be full or unavailable.');
            throw e;
        }
    }

    /**
     * Get all custom maps from IndexedDB
     * @returns {Promise<Array>} List of map data objects
     */
    static async getAllMaps() {
        try {
            const db = await this._getDB();
            return await new Promise((resolve) => {
                const tx = db.transaction(this.STORE_NAME, 'readonly');
                const store = tx.objectStore(this.STORE_NAME);
                const request = store.getAll();

                request.onsuccess = () => resolve(request.result || []);
                request.onerror = (e) => {
                    console.error('Failed to read maps:', e.target.error);
                    resolve([]);
                };
                tx.onabort = () => resolve([]);
            });
        } catch (e) {
            console.error('Failed to open map database:', e);
            return [];
        }
    }

    /**
     * Get a map by index or name
     * @param {string|number} identifier - The map name or index
     */
    static async getMap(identifier) {
        if (typeof identifier === 'number') {
            const maps = await this.getAllMaps();
            return maps[identifier];
        }
        // By name: one direct key lookup instead of loading every map
        try {
            const db = await this._getDB();
            return await new Promise((resolve) => {
                const tx = db.transaction(this.STORE_NAME, 'readonly');
                const request = tx.objectStore(this.STORE_NAME).get(identifier);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => resolve(undefined);
                tx.onabort = () => resolve(undefined);
            });
        } catch (e) {
            console.error('Failed to read map:', e);
            return undefined;
        }
    }

    /**
     * A 240×120 PNG data URL preview of a terrain image (or null).
     */
    static makeThumbnail(terrainUrl, width = 240, height = 120) {
        return new Promise((resolve) => {
            if (typeof terrainUrl !== 'string' || !terrainUrl.startsWith('data:image/')) {
                resolve(null);
                return;
            }
            const img = new Image();
            img.onload = () => {
                try {
                    const c = document.createElement('canvas');
                    c.width = width;
                    c.height = height;
                    c.getContext('2d').drawImage(img, 0, 0, width, height);
                    resolve(c.toDataURL('image/png'));
                } catch (e) {
                    resolve(null);
                }
            };
            img.onerror = () => resolve(null);
            img.src = terrainUrl;
        });
    }

    /**
     * Delete a map from IndexedDB
     * @param {string} mapName - The name of the map to delete
     */
    static async deleteMap(mapName) {
        try {
            const db = await this._getDB();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(this.STORE_NAME, 'readwrite');
                const store = tx.objectStore(this.STORE_NAME);
                store.delete(mapName);
                tx.onabort = (e) => reject(e.target.error || new Error('Map delete aborted'));

                tx.oncomplete = () => {
                    log.debug('🗺️ Map deleted:', mapName);
                    resolve();
                };
                tx.onerror = (e) => {
                    console.error('Failed to delete map:', e.target.error);
                    reject(e.target.error);
                };
            });
        } catch (e) {
            console.error('Map delete error:', e);
        }
    }
}
