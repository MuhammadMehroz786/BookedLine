'use strict';
// Small shared helpers: ids, merging, colour maths, URL normalisation, concurrency.

const crypto = require('crypto');

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function randomToken(len = 4) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function slugify(s, max = 18) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

// Embed ID: short slug-ish random id, e.g. "acme-7k2p".
function clientId(name) {
  const base = slugify(name) || 'concierge';
  return `${base}-${randomToken(4)}`;
}

function uid(prefix = '') {
  return prefix + Date.now().toString(36) + randomToken(6);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Deep merge: objects merge recursively, arrays and scalars replace.
// `undefined` and `null` in the patch mean "no change".
function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return patch === undefined || patch === null ? base : patch;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) continue;
    out[k] = isPlainObject(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function clip(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

function str(v) {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

// ---------- colour ----------

function parseHex(hex) {
  let h = String(hex || '').trim().replace('#', '');
  if (h.length === 3 || h.length === 4) h = h.slice(0, 3).split('').map((c) => c + c).join('');
  if (h.length === 8) h = h.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function toHex([r, g, b]) {
  return '#' + [r, g, b].map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0')).join('');
}

function isHex(v) {
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim());
}

function normHex(v, fallback) {
  const rgb = parseHex(v);
  return rgb ? toHex(rgb) : fallback;
}

function luminance(hex) {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  const [r, g, b] = rgb.map((c) => {
    c /= 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

// Readable foreground for a background colour.
function onColor(bg, dark = '#111418', light = '#ffffff') {
  // Prefer white text; switch to dark ink when white falls short of WCAG AA (4.5:1),
  // and to pure black when even the ink falls short (mid-tone brand colours like #117af3).
  if (contrast(bg, light) >= 4.5) return light;
  if (contrast(bg, dark) >= 4.5) return dark;
  const best = [light, dark, '#000000'].sort((a, b) => contrast(bg, b) - contrast(bg, a))[0];
  return best;
}

function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}

function hslToRgb([h, s, l]) {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
}

// Darken/lighten a colour until it reaches a contrast target against `against`.
function ensureContrast(fg, against, target = 4.5) {
  const rgb = parseHex(fg);
  if (!rgb) return fg;
  if (contrast(fg, against) >= target) return toHex(rgb);
  const [h, s, l] = rgbToHsl(rgb);
  const darker = luminance(against) > 0.4;
  let cur = l;
  for (let i = 0; i < 40; i++) {
    cur = darker ? cur - 0.025 : cur + 0.025;
    cur = Math.max(0, Math.min(1, cur));
    const hex = toHex(hslToRgb([h, s, cur]));
    if (contrast(hex, against) >= target) return hex;
  }
  return darker ? '#111418' : '#ffffff';
}

// ---------- URLs ----------

function normUrl(u, base) {
  try {
    const url = base ? new URL(u, base) : new URL(u);
    if (!/^https?:$/.test(url.protocol)) return null;
    url.hash = '';
    let s = url.toString();
    if (url.pathname !== '/' && s.endsWith('/') && !url.search) s = s.slice(0, -1);
    return s;
  } catch {
    return null;
  }
}

// Key used to compare URLs loosely (no protocol, no www, no trailing slash, no hash).
function urlKey(u) {
  try {
    const url = new URL(u);
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    let p = url.pathname.replace(/\/+$/, '') || '/';
    return host + p + (url.search || '');
  } catch {
    return String(u || '').trim().toLowerCase();
  }
}

function pathOf(u) {
  try {
    return new URL(u).pathname.replace(/\/+$/, '') || '/';
  } catch {
    const s = String(u || '').split(/[?#]/)[0];
    return s.replace(/\/+$/, '') || '/';
  }
}

// ---------- concurrency ----------

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        results[idx] = { error: err };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;

function validEmail(v) {
  return typeof v === 'string' && v.length <= 254 && EMAIL_RE.test(v.trim());
}

function validPhone(v) {
  if (typeof v !== 'string') return false;
  if (!/^[+()\d\s.\-x]{7,25}$/i.test(v.trim())) return false;
  const digits = v.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

function googleFontsHref(families) {
  const list = (families || []).filter(Boolean);
  if (!list.length) return '';
  const parts = list.map((f) => {
    const [name, weights] = String(f).split(':');
    const fam = name.trim().replace(/\s+/g, '+');
    const w = (weights || '400,500,600,700')
      .split(/[,;]/)
      .map((x) => x.trim())
      .filter((x) => /^\d{3}$/.test(x))
      .sort();
    return `family=${fam}${w.length ? ':wght@' + w.join(';') : ''}`;
  });
  return `https://fonts.googleapis.com/css2?${parts.join('&')}&display=swap`;
}

module.exports = {
  randomToken, slugify, clientId, uid, isPlainObject, deepMerge, clone, clip, str,
  parseHex, toHex, isHex, normHex, luminance, contrast, onColor, rgbToHsl, hslToRgb, ensureContrast,
  normUrl, urlKey, pathOf, pool, sleep, validEmail, validPhone, googleFontsHref,
};
