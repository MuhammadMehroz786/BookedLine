'use strict';
// Syntax-check every JS file and validate OpenAI strict schemas + Live tool schemas.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'check';
const root = path.join(__dirname, '..');
let failed = 0;
for (const dir of ['src', 'public', 'scripts']) {
  for (const f of fs.readdirSync(path.join(root, dir)).filter((x) => x.endsWith('.js'))) {
    try {
      execFileSync(process.execPath, ['--check', path.join(root, dir, f)], { stdio: 'pipe' });
    } catch (err) {
      failed++;
      console.error(`syntax: ${dir}/${f}\n${err.stderr}`);
    }
  }
}

const { strictProblems } = require('../src/llm');
const agents = require('../src/agents');
const calls = require('../src/calls');
for (const [name, schema] of [['agent_draft', agents.DRAFT_SCHEMA], ['call_summary', calls.SUMMARY_SCHEMA]]) {
  const p = strictProblems(schema);
  if (p.length) {
    failed++;
    console.error(`schema ${name}:`, p);
  }
}
const all = agents.normalize({ company: 'X', goal: 'y', transferNumber: '+14155550123', webSearch: true });
// Include a form follow-up script so save_answers is checked too.
const formsMod = require('../src/forms');
const fu = formsMod.followUpScript(formsMod.normalize({}), { contact: { name: 'Sam' } });
const answersProblems = strictProblems(formsMod.answersSchema(fu.questions));
if (answersProblems.length) {
  failed++;
  console.error('schema followup_answers:', answersProblems);
}
for (const t of agents.tools(all, { followUp: fu }).filter((t) => t.type === 'function')) {
  const p = strictProblems(t.parameters);
  if (p.length) {
    failed++;
    console.error(`tool ${t.name}:`, p);
  }
}
const bookingAgent = agents.normalize({
  company: 'Pine Plumbing',
  goal: 'Book visits',
  bookJobs: true,
  emergencyTransfer: true,
  emergencyCell: '+14155550100',
  transferNumber: '+14155550100',
  languages: 'both',
  role: 'hvac',
  businessHours: 'Closed Sundays',
});
const names = agents.tools(bookingAgent).map((t) => t.name || t.type);
if (!names.includes('book_job') || !names.includes('transfer_call')) {
  failed++;
  console.error('tool list missing book_job or transfer_call', names);
}
for (const t of agents.tools(bookingAgent).filter((t) => t.type === 'function')) {
  const p = strictProblems(t.parameters);
  if (p.length) {
    failed++;
    console.error(`tool ${t.name}:`, p);
  }
}
const prompt = agents.voicePrompt(bookingAgent, { direction: 'inbound' });
if (!/switch to Spanish and stay there/.test(prompt) || !/any hour/i.test(prompt)) {
  failed++;
  console.error('receptionist prompt missing Spanish switching or all-hours emergencies');
}
const emergency = require('../src/emergency');
const language = require('../src/language');
if (!emergency.shouldTransfer('the pipe burst', { hours: 'Closed', at: new Date('2026-01-04T08:00:00Z') })) {
  failed++;
  console.error('burst pipe was not treated as an emergency');
}
if (emergency.isEmergency('I need a quote for a new faucet')) {
  failed++;
  console.error('a routine faucet quote was treated as an emergency');
}
if (language.detect('Hola, necesito ayuda con la calefacción') !== 'es' || language.detect('Hi, I need a plumber tomorrow') !== 'en') {
  failed++;
  console.error('Spanish detection failed');
}
console.log(failed ? `check: ${failed} problem(s)` : 'check: ok');
process.exit(failed ? 1 : 0);
