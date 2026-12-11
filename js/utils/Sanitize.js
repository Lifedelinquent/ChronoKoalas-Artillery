/**
 * Sanitize - helpers for putting untrusted strings (imported map names,
 * remote player names/colours, localStorage values) into the DOM safely.
 */

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape a value for use inside HTML text or a quoted attribute. */
export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}

/** A CSS colour we can trust: #RGB / #RRGGBB / #RRGGBBAA, else the fallback. */
export function safeColor(value, fallback = '#ffffff') {
    return (typeof value === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value))
        ? value : fallback;
}

/** Only raster data: URLs and same-origin relative asset paths are allowed. */
export function safeImageUrl(value) {
    if (typeof value !== 'string') return '';
    if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(value)) return value;
    if (/^(?:\.?\/)?[\w\-./]+\.(png|jpe?g|gif|webp|svg)$/i.test(value) && !value.includes('..')) return value;
    return '';
}
