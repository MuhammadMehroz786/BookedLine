'use strict';
// Signing (sessions, media-stream tokens), password hashing, and AES-256-GCM encryption of stored
// credentials (Twilio auth tokens, OpenAI keys). Everything derives from SESSION_SECRET.

const crypto = require('crypto');

let SECRET = process.env.SESSION_SECRET || '';
if (!SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error('[secrets] SESSION_SECRET is required in production (it encrypts stored credentials). Exiting.');
    process.exit(1);
  }
  SECRET = 'dev-only-insecure-secret';
  console.warn('[secrets] SESSION_SECRET is not set: using an insecure development secret.');
}

const ENC_KEY = crypto.createHash('sha256').update('enc:' + SECRET).digest();
const MAC_KEY = crypto.createHash('sha256').update('mac:' + SECRET).digest();

function sign(value) {
  return crypto.createHmac('sha256', MAC_KEY).update(String(value)).digest('base64url');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Token bound to a kind + subject with an expiry: "<exp>.<mac>".
function makeToken(kind, subject, ttlMs) {
  const exp = Date.now() + ttlMs;
  return `${exp}.${sign(`${kind}.${subject}.${exp}`)}`;
}

function checkToken(kind, subject, token) {
  if (!token) return false;
  const [exp, mac] = String(token).split('.');
  if (!exp || !mac || Number(exp) < Date.now()) return false;
  return safeEqual(mac, sign(`${kind}.${subject}.${exp}`));
}

// Session token carries the user id: "<userId>.<exp>.<mac>".
function makeSession(userId, ttlMs) {
  return `${userId}.${makeToken('session', userId, ttlMs)}`;
}

function readSession(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [userId, exp, mac] = parts;
  return checkToken('session', userId, `${exp}.${mac}`) ? userId : null;
}

function encrypt(plain) {
  if (plain == null || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

function decrypt(box) {
  if (!box) return null;
  try {
    const [v, iv, tag, data] = String(box).split('.');
    if (v !== 'v1') return null;
    const d = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
  } catch {
    console.warn('[secrets] could not decrypt a stored credential (SESSION_SECRET changed?)');
    return null;
  }
}

// "••••1234" style hint for showing a saved secret without revealing it.
function hint(plain) {
  if (!plain) return '';
  return '••••' + String(plain).slice(-4);
}

// Async scrypt runs on the libuv thread pool, so logins never stall live call audio on the event loop.
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(String(pw), salt, 64, (err, key) => (err ? rej(err) : res(key))));

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt);
  return `scrypt.${salt.toString('base64url')}.${hash.toString('base64url')}`;
}

async function verifyPassword(pw, stored) {
  const [kind, salt, hash] = String(stored || '').split('.');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const got = await scrypt(pw, Buffer.from(salt, 'base64url'));
  const want = Buffer.from(hash, 'base64url');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

module.exports = { sign, safeEqual, makeToken, checkToken, makeSession, readSession, encrypt, decrypt, hint, hashPassword, verifyPassword };
