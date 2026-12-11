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
        this.entityCount = 0;
    }

    /**
     * Clear all cells (only the ones that were used)
     */
    clear() {
        for (let i = 0; i < this.dirtyCells.length; i++) {
            this.cells[this.dirtyCells[i]].length = 0;
        }
        this.dirtyCells.length = 0;
        this.entityCount = 0;
    }

    clampCol(col) { return col < 0 ? 0 : (col >= this.cols ? this.cols - 1 : col); }
    clampRow(row) { return row < 0 ? 0 : (row >= this.rows ? this.rows - 1 : row); }

    /**
     * Get cell index from world coordinates
     */
    getCellIndex(x, y) {
        const col = this.clampCol(Math.floor(x / this.cellSize));
        const row = this.clampRow(Math.floor(y / this.cellSize));
        return row * this.cols + col;
    }

    /**
     * Visit every cell index an AABB overlaps (clamped into the grid, so
     * out-of-world boxes land in the edge cells).
     */
    forEachCell(x, y, width, height, fn) {
        const cs = this.cellSize;
        const minCol = this.clampCol(Math.floor((x - width / 2) / cs));
        const maxCol = this.clampCol(Math.floor((x + width / 2) / cs));
        const minRow = this.clampRow(Math.floor((y - height / 2) / cs));
        const maxRow = this.clampRow(Math.floor((y + height / 2) / cs));
        for (let row = minRow; row <= maxRow; row++) {
            for (let col = minCol; col <= maxCol; col++) {
                fn(row * this.cols + col);
            }
        }
    }

    /**
     * Get all cell indices that an AABB overlaps
     */
    getCellsForAABB(x, y, width, height) {
        const indices = [];
        this.forEachCell(x, y, width, height, idx => indices.push(idx));
        return indices;
    }

    /**
     * Get all cell indices within a radius (for explosion checks)
     */
    getCellsInRadius(x, y, radius) {
        return this.getCellsForAABB(x, y, radius * 2, radius * 2);
    }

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
        this.entityCount++;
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
     * Query all entities near a point
     */
    queryPoint(x, y) {
        return this.cells[this.getCellIndex(x, y)].slice();
    }

    /**
     * Query all entities within an AABB
     */
    queryAABB(x, y, width, height) {
        const stamp = ++queryStamp;
        const result = [];
        this.forEachCell(x, y, width, height, idx => {
            for (const entity of this.cells[idx]) {
                if (entity._gridStamp === stamp) continue;
                entity._gridStamp = stamp;
                result.push(entity);
            }
        });
        return result;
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

    /**
     * Get entities in radius (alias for common usage in Game.js)
     */
    getNearby(x, y, radius) {
        const result = [];
        this.forEachInRadius(x, y, radius, entity => { result.push(entity); });
        return result;
    }

    /**
     * Rebuild the entire grid from a list of entities
     */
    rebuild(entities) {
        this.clear();
        for (let i = 0; i < entities.length; i++) {
            this.insert(entities[i]);
        }
    }

    /**
     * Get debug info about grid usage
     */
    getDebugInfo() {
        let maxPerCell = 0;
        for (const idx of this.dirtyCells) {
            maxPerCell = Math.max(maxPerCell, this.cells[idx].length);
        }
        return {
            gridSize: `${this.cols}x${this.rows}`,
            cellSize: this.cellSize,
            totalCells: this.cells.length,
            nonEmptyCells: this.dirtyCells.length,
            totalEntities: this.entityCount,
            maxPerCell
        };
    }
}
