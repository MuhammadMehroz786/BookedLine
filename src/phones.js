'use strict';
// Phone helpers shared by SMS and Jobber. Kept separate so those modules don't import each other.

const { str } = require('./util');

const E164 = /^\+[1-9]\d{6,14}$/;

function toE164(raw, defaultCountry = '+1') {
  const s = str(raw);
  if (!s) return '';
  const digits = s.replace(/\D/g, '');
  let out;
  if (s.startsWith('+')) out = '+' + digits;
  else if (s.startsWith('00')) out = '+' + digits.slice(2);
  else {
    const cc = defaultCountry.replace('+', '');
    const local = digits.replace(/^0+/, '');
    out = digits.startsWith(cc) && digits.length > 10 ? '+' + digits : `+${cc}${local}`;
  }
  return E164.test(out) ? out : '';
}

function digits(raw) {
  return String(raw || '').replace(/\D/g, '');
}

// True when two numbers are the same, ignoring formatting and a leading country code.
function samePhone(a, b) {
  const da = digits(a);
  const db = digits(b);
  if (!da || !db) return false;
  if (da === db) return true;
  const aa = da.length > 10 ? da.slice(-10) : da;
  const bb = db.length > 10 ? db.slice(-10) : db;
  return aa.length >= 7 && aa === bb;
}

module.exports = { E164, toE164, digits, samePhone };
