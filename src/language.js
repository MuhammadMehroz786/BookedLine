'use strict';
// Caller-language detection for the live bridge. The server tells the voice model which language
// to use; it does not wait for the model to notice on its own.

// Spanish markers that are rare in English shop calls. Accents are stripped before matching.
const SPANISH = /[¿¡]|\b(hola|buenos|buenas|necesito|quiero|por favor|gracias|manana|plomero|fontanero|calefaccion|tuberia|direccion|gotea|llave|horario|usted|senor|senora|reparacion|urgente|inundo|inundacion|revento|reventad[ao]|no funciona|no hay)\b/i;
const ENGLISH = /\b(the|need|heat|pipe|appointment|tuesday|wednesday|thursday|friday|faucet|please|thanks|hello|calling|water|morning|afternoon|someone|look|kitchen|furnace|boiler)\b/i;

function fold(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}/gu, '');
}

// 'es' | 'en' | null when the turn is too thin to call.
function detect(text) {
  const s = fold(text);
  if (s.trim().length < 3) return null;
  const es = SPANISH.test(s);
  const en = ENGLISH.test(s);
  if (es && !en) return 'es';
  if (en && !es) return 'en';
  if (es && en) return /[¿¡]|calefaccion|plomero|fontanero|tuberia|necesito|por favor|gotea|llave/i.test(s) ? 'es' : 'en';
  return null;
}

function instruction(lang) {
  if (lang === 'es') {
    return 'Language switch: the caller is speaking Spanish. Speak only Spanish (neutral Latin American) for the rest of this call, including your next sentence. Do not answer in English unless they switch back.';
  }
  return 'Language switch: the caller is speaking English. Speak only English for the rest of this call unless they switch to Spanish.';
}

module.exports = { detect, instruction };
