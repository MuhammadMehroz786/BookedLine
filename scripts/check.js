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
for (const t of agents.tools(all).filter((t) => t.type === 'function')) {
  const p = strictProblems(t.parameters);
  if (p.length) {
    failed++;
    console.error(`tool ${t.name}:`, p);
  }
}
console.log(failed ? `check: ${failed} problem(s)` : 'check: ok');
process.exit(failed ? 1 : 0);
