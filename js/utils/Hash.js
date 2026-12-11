/**
 * Hash - FNV-1a helpers for fingerprinting simulation state.
 *
 * Multiplayer compares these fingerprints between clients every turn, so
 * they hash the EXACT bit pattern of each number: two doubles that differ
 * only in their last bit produce different hashes.
 */

export const FNV_OFFSET = 0x811C9DC5;
const FNV_PRIME = 0x01000193;

// DataView with explicit little-endian reads, so the hash doesn't depend on
// the platform's byte order.
const numView = new DataView(new ArrayBuffer(8));

/** Fold a 32-bit integer into a hash. */
export function hashInt(h, n) {
    let w = n >>> 0;
    for (let b = 0; b < 4; b++) {
        h ^= w & 0xFF;
        h = Math.imul(h, FNV_PRIME);
        w >>>= 8;
    }
    return h >>> 0;
}

/** Fold a number (all 64 bits of its double) into a hash. */
export function hashNumber(h, n) {
    // Normalize -0 to 0 and every NaN payload to the canonical NaN
    if (n === 0) n = 0;
    else if (n !== n) n = NaN;
    numView.setFloat64(0, n, true);
    return hashInt(hashInt(h, numView.getUint32(0, true)), numView.getUint32(4, true));
}

/** Fold a string into a hash. */
export function hashString(h, s) {
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i) & 0xFFFF;
        h = Math.imul(h, FNV_PRIME);
    }
    return hashInt(h, s.length);
}

// Type tags keep structurally different values apart ('' vs [] vs {}).
const TAG_NUMBER = 0x10, TAG_STRING = 0x11, TAG_TRUE = 0x12, TAG_FALSE = 0x13,
    TAG_NULL = 0x14, TAG_ARRAY = 0x15, TAG_OBJECT = 0x16;

/**
 * Fold any JSON-like value (numbers, strings, booleans, null, arrays, plain
 * objects) into a hash. Every value is tagged with its type, and object keys
 * are visited in sorted order, so insertion order doesn't matter.
 */
export function hashValue(h, v) {
    if (typeof v === 'number') return hashNumber(hashInt(h, TAG_NUMBER), v);
    if (typeof v === 'string') return hashString(hashInt(h, TAG_STRING), v);
    if (typeof v === 'boolean') return hashInt(h, v ? TAG_TRUE : TAG_FALSE);
    if (v === null || v === undefined) return hashInt(h, TAG_NULL);
    if (Array.isArray(v)) {
        h = hashInt(hashInt(h, TAG_ARRAY), v.length);
        for (let i = 0; i < v.length; i++) h = hashValue(h, v[i]);
        return h;
    }
    const keys = Object.keys(v).sort();
    h = hashInt(hashInt(h, TAG_OBJECT), keys.length);
    for (const key of keys) {
        h = hashString(h, key);
        h = hashValue(h, v[key]);
    }
    return h;
}
