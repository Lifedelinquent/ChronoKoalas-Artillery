/**
 * SpatialGrid - Spatial partitioning for efficient proximity queries
 *
 * Divides the world into a grid of cells. Entities are registered in the cells
 * they overlap. When checking for collisions, only entities in nearby cells
 * are checked instead of all entities.
 *
 * Allocation-free on the hot path: cell arrays are created once and only the
 * cells touched since the last clear() are emptied. Entities outside the world
 * (koalas flung above the top, or past the sides) are clamped into the edge
 * cells so they can still be found.
 */

let queryStamp = 0;

export class SpatialGrid {
    constructor(worldWidth, worldHeight, cellSize = 100) {
        this.worldWidth = worldWidth;
        this.worldHeight = worldHeight;
        this.cellSize = cellSize;

        // Calculate grid dimensions
        this.cols = Math.max(1, Math.ceil(worldWidth / cellSize));
        this.rows = Math.max(1, Math.ceil(worldHeight / cellSize));

        // One array per cell, allocated once
        this.cells = new Array(this.cols * this.rows);
        for (let i = 0; i < this.cells.length; i++) this.cells[i] = [];
        this.dirtyCells = [];
    }

    /**
     * Clear all cells (only the ones that were used)
     */
    clear() {
        for (let i = 0; i < this.dirtyCells.length; i++) {
            this.cells[this.dirtyCells[i]].length = 0;
        }
        this.dirtyCells.length = 0;
    }

    clampCol(col) { return col < 0 ? 0 : (col >= this.cols ? this.cols - 1 : col); }
    clampRow(row) { return row < 0 ? 0 : (row >= this.rows ? this.rows - 1 : row); }

    /**
     * Insert an entity into the grid
     * Entity must have: x, y, and optionally width/height (defaults to point)
     */
    insert(entity) {
        const width = entity.width || 0;
        const height = entity.height || 0;
        const cs = this.cellSize;
        const minCol = this.clampCol(Math.floor((entity.x - width / 2) / cs));
        const maxCol = this.clampCol(Math.floor((entity.x + width / 2) / cs));
        const minRow = this.clampRow(Math.floor((entity.y - height / 2) / cs));
        const maxRow = this.clampRow(Math.floor((entity.y + height / 2) / cs));
        for (let row = minRow; row <= maxRow; row++) {
            for (let col = minCol; col <= maxCol; col++) {
                const idx = row * this.cols + col;
                const cell = this.cells[idx];
                if (cell.length === 0) this.dirtyCells.push(idx);
                cell.push(entity);
            }
        }
    }

    /**
     * Visit each entity within the radius once (entity, distance). The
     * callback may return true to stop early.
     */
    forEachInRadius(x, y, radius, fn) {
        const stamp = ++queryStamp;
        const radiusSq = radius * radius;
        const cs = this.cellSize;
        const minCol = this.clampCol(Math.floor((x - radius) / cs));
        const maxCol = this.clampCol(Math.floor((x + radius) / cs));
        const minRow = this.clampRow(Math.floor((y - radius) / cs));
        const maxRow = this.clampRow(Math.floor((y + radius) / cs));
        for (let row = minRow; row <= maxRow; row++) {
            for (let col = minCol; col <= maxCol; col++) {
                const cell = this.cells[row * this.cols + col];
                for (let i = 0; i < cell.length; i++) {
                    const entity = cell[i];
                    if (entity._gridStamp === stamp) continue;
                    entity._gridStamp = stamp;
                    const dx = entity.x - x;
                    const dy = entity.y - y;
                    const distSq = dx * dx + dy * dy;
                    if (distSq <= radiusSq && fn(entity, Math.sqrt(distSq))) return;
                }
            }
        }
    }

    /**
     * Query all entities within a radius (for explosions, damage, etc.)
     */
    queryRadius(x, y, radius) {
        const result = [];
        this.forEachInRadius(x, y, radius, (entity, distance) => {
            result.push({ entity, distance });
        });
        return result;
    }
}
