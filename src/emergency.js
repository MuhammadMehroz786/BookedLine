'use strict';
// Server-side emergency detection for plumbing and HVAC calls.
// A match always means "transfer now", including nights, weekends and holidays.
// The model is not asked to decide whether the call can wait.

const PATTERNS = [
  { id: 'no_heat', re: /\b(no|without|lost)\s+heat\b|\bno\s+heating\b|\bheat(?:er|ing)?\s+(?:is\s+)?(?:out|gone|dead|broken|down)\b|\bfurnace\s+(?:is\s+)?(?:out|dead|down|broken|not working|won't start)\b|\bheater\s+(?:is\s+)?(?:out|not working|broken|dead)\b|\bno\s+(?:hot\s+)?water\s+and\s+(?:it'?s|it is)\s+(?:freezing|an emergency)\b/i },
  { id: 'burst_pipe', re: /\bburst\s+pipes?\b|\bpipes?\s+(?:just\s+)?burst\b|\bbusted\s+pipes?\b|\bbroken\s+(?:water\s+)?pipes?\b|\bpipe\s+(?:just\s+)?(?:burst|broke|broken|busted)\b|\bmain\s+(?:water\s+)?line\s+(?:broke|burst|broken)\b/i },
  { id: 'flood', re: /\bflood(?:ing|ed)?\b|\bwater\s+(?:everywhere|gushing|pouring|spewing)\b/i },
  { id: 'sewage', re: /\bsewage\b|\bsewer\s+backup\b/i },
  { id: 'gas', re: /\b(?:smell(?:s|ing)?\s+(?:of\s+)?gas|gas\s+smell|gas\s+leak|odor\s+of\s+gas)\b/i },
  { id: 'co', re: /\bcarbon\s+monoxide\b|\bco\s+alarm\b|\bco\s+detector\b/i },
  { id: 'no_heat_es', re: /no\s+hay\s+calefacci[oó]n|sin\s+calefacci[oó]n|no\s+tengo\s+(?:calor|calefacci[oó]n)|se\s+qued[oó]\s+sin\s+calor|la\s+calefacci[oó]n\s+no\s+funciona/i },
  { id: 'burst_es', re: /se\s+revent[oó]\s+(?:la\s+)?tuber[ií]a|tuber[ií]a\s+reventada|tubo\s+reventado|tuber[ií]a\s+rota|se\s+rompi[oó]\s+(?:el\s+)?tubo/i },
  { id: 'flood_es', re: /inundaci[oó]n|se\s+est[aá]\s+inundando|agua\s+por\s+todos\s+lados/i },
  { id: 'gas_es', re: /olor\s+a\s+gas|fuga\s+de\s+gas/i },
  { id: 'co_es', re: /mon[oó]xido\s+de\s+carbono/i },
];

function match(text) {
  const s = String(text || '');
  if (!s.trim()) return null;
  for (const p of PATTERNS) if (p.re.test(s)) return { id: p.id, text: s };
  return null;
}

function isEmergency(text) {
  return !!match(text);
}

// `hours` and `at` are accepted so callers can pass the shop schedule.
// They are intentionally ignored: emergencies transfer 24 hours a day.
function shouldTransfer(text, { hours, at } = {}) {
  void hours;
  void at;
  return isEmergency(text);
}

module.exports = { PATTERNS, match, isEmergency, shouldTransfer };
