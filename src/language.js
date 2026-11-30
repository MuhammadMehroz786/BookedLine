'use strict';
// Detect a Spanish-speaking caller from their words so the receptionist can
// switch languages on the server, not only when the model feels like it.

const STRONG = [
  'hola', 'necesito', 'gracias', 'calefaccion', 'calefacción', 'tuberia', 'tubería',
  'calentador', 'manana', 'mañana', 'senor', 'señor', 'senora', 'señora', 'ayuda',
  'emergencia', 'revento', 'reventó', 'inundacion', 'inundación', 'quiero', 'tecnico',
  'técnico', 'por favor', 'buenos dias', 'buenos días', 'buenas tardes', 'buenas noches',
  'aire acondicionado', 'fontanero', 'plomero', 'calefaccion', 'fuga',
];

function fold(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function detect(text) {
  const raw = String(text || '').trim();
  if (!raw) return 'en';
  const folded = fold(raw);
  let hits = 0;
  for (const w of STRONG) {
    const needle = fold(w);
    if (needle.includes(' ')) {
      if (folded.includes(needle)) hits += 2;
    } else if (new RegExp(`\\b${needle}\\b`, 'i').test(folded)) hits += 1;
  }
  const accent = /[áéíóúñ¿¡]/i.test(raw);
  if (hits >= 2 || (accent && hits >= 1)) return 'es';
  return 'en';
}

function allowsSpanish(agent) {
  if (!agent) return false;
  if (agent.languages === 'both' || agent.languages === 'es') return true;
  return /spanish|espa[nñ]ol/i.test(agent.language || '');
}

module.exports = { detect, allowsSpanish };
