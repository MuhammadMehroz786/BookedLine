'use strict';
// Deterministic emergency categories for plumbing and HVAC.
// This does not ask a model, and it does not look at the clock: a match transfers at any hour.

// Patterns are ASCII. classify() strips accents first, because JavaScript \b does not treat ó/ñ as word characters.
const CATEGORIES = [
  {
    id: 'burst_pipe',
    label: 'Burst pipe or flooding',
    re: [
      /\bburst (?:pipe|pipes|main)\b/i,
      /\bpipe(?:s)? (?:burst|bursting|broke|broken)\b/i,
      /\bbroken (?:pipe|main|water line)\b/i,
      /\bwater (?:is )?(?:everywhere|pouring|gushing|flooding)\b/i,
      /\b(?:house|basement|home|ceiling) (?:is )?flood(?:ing|ed)\b/i,
      /\bflood(?:ing|ed) (?:the )?(?:house|basement|home)\b/i,
      /\bse revento\b/i,
      /\btuberia (?:rota|reventada|estallada|estallado)\b/i,
      /\b(?:cano|tubo) (?:roto|reventado|estallado|estallada)\b/i,
      /\bagua por (?:todos lados|todas partes)\b/i,
      /\bse inundo\b/i,
    ],
  },
  {
    id: 'gas',
    label: 'Gas smell',
    re: [/\bsmell(?:s|ing)? (?:of )?gas\b/i, /\bgas (?:smell|leak|leaking)\b/i, /\bolor a gas\b/i, /\bhuele a gas\b/i, /\bfuga de gas\b/i],
  },
  {
    id: 'co',
    label: 'Carbon monoxide',
    re: [/\bcarbon monoxide\b/i, /\bco (?:alarm|detector) (?:is )?(?:going off|beeping|sounding)\b/i, /\bmonoxido\b/i],
  },
  {
    id: 'sewage',
    label: 'Sewage backup',
    re: [/\bsewage\b/i, /\bsewer (?:is )?back(?:ing|ed)? up\b/i, /\baguas negras\b/i, /\bse tapa el drenaje\b/i],
  },
  {
    id: 'no_heat',
    label: 'No heat',
    re: [
      /\bno heat\b/i,
      /\bheat(?:ing)? (?:is |has )?(?:out|gone|died|dead|not working|broke(?:n)?|down|off|failed)\b/i,
      /\b(?:furnace|heater|boiler) (?:is |has )?(?:out|gone|died|dead|not working|broke(?:n)?|down|off|failed)\b/i,
      /\bfreezing (?:in|inside)\b/i,
      /\bno (?:hay )?(?:calor|calefaccion)\b/i,
      /\bsin calefaccion\b/i,
      /\b(?:la )?calefaccion no (?:funciona|sirve|prende|anda|calienta)\b/i,
      /\bno calienta\b/i,
    ],
  },
  {
    id: 'no_cool',
    label: 'No cooling',
    re: [
      /\bno (?:a\/c|ac|air(?: conditioning)?|cool(?:ing)?)\b/i,
      /\b(?:a\/c|ac|air(?: conditioning)?|cooling) (?:is |has )?(?:out|gone|dead|not working|broke(?:n)?|down|off)\b/i,
      /\bnot cooling\b/i,
      /\bsin aire\b/i,
      /\bno (?:hay )?aire acondicionado\b/i,
      /\bel aire no (?:funciona|enfria|prende|sirve)\b/i,
    ],
  },
];

function fold(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}/gu, '');
}

const ROUTINE = 'routine';

function classify(text) {
  const s = fold(text);
  if (!s.trim()) return null;
  for (const cat of CATEGORIES) {
    if (cat.re.some((re) => re.test(s))) return { id: cat.id, label: cat.label };
  }
  return null;
}

function byId(id) {
  return CATEGORIES.find((c) => c.id === id) || null;
}

function enumValues() {
  return [...CATEGORIES.map((c) => c.id), ROUTINE];
}

function promptList() {
  return CATEGORIES.map((c) => c.label.toLowerCase()).join(', ');
}

module.exports = { CATEGORIES, ROUTINE, classify, byId, enumValues, promptList };
