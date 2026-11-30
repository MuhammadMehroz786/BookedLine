'use strict';
// Guided setup for a shop owner: business, hours, services, emergency cell,
// language, Jobber, and a phone number. Defaults are filled in so a owner
// can accept them and move on.

const { str, clip } = require('./util');
const agents = require('./agents');

const STEPS = ['business', 'hours', 'services', 'emergency', 'language', 'jobber', 'number'];

const SERVICES = {
  plumbing: ['Drain cleaning', 'Leaky faucets and toilets', 'Water heaters', 'Leaks and burst pipes', 'Sewer backups'],
  hvac: ['No heat', 'No cooling', 'Furnace tune-up', 'AC repair', 'Thermostat problems'],
};

const DEFAULT_HOURS = 'Monday to Friday, 8:00am to 5:00pm. Emergencies are answered any time, day or night.';

function blank(trade) {
  const t = trade === 'hvac' ? 'hvac' : 'plumbing';
  return {
    complete: false,
    step: 'business',
    businessName: '',
    trade: t,
    city: '',
    phone: '',
    hours: DEFAULT_HOURS,
    services: SERVICES[t].slice(),
    emergencyCell: '',
    languages: 'both',
    jobberSkipped: false,
    numberSkipped: false,
  };
}

function normalize(input = {}, previous = {}) {
  const base = { ...blank(previous.trade), ...previous };
  const src = input || {};
  const out = { ...base };
  if (src.businessName != null) out.businessName = clip(str(src.businessName), 120);
  if (src.trade != null) out.trade = src.trade === 'hvac' ? 'hvac' : 'plumbing';
  if (src.city != null) out.city = clip(str(src.city), 80);
  if (src.phone != null) out.phone = clip(str(src.phone), 30);
  if (src.hours != null) out.hours = clip(str(src.hours), 500) || DEFAULT_HOURS;
  if (src.services != null) {
    const list = Array.isArray(src.services) ? src.services : String(src.services).split(/\n|,/);
    out.services = list.map((s) => clip(str(s), 80)).filter(Boolean).slice(0, 12);
    if (!out.services.length) out.services = SERVICES[out.trade].slice();
  }
  if (src.emergencyCell != null) out.emergencyCell = str(src.emergencyCell).replace(/[\s()-]/g, '');
  if (src.languages != null) out.languages = ['en', 'es', 'both'].includes(src.languages) ? src.languages : 'both';
  if (src.jobberSkipped != null) out.jobberSkipped = !!src.jobberSkipped;
  if (src.numberSkipped != null) out.numberSkipped = !!src.numberSkipped;
  if (src.step && (STEPS.includes(src.step) || src.step === 'done')) out.step = src.step;
  if (src.complete != null) out.complete = !!src.complete;
  if (out.complete) out.step = 'done';
  if (out.emergencyCell && !agents.E164.test(out.emergencyCell)) out.emergencyCell = '';
  return out;
}

function problems(state) {
  const errs = [];
  if (!state.businessName) errs.push('Add the name customers know you by.');
  if (state.trade !== 'plumbing' && state.trade !== 'hvac') errs.push('Choose plumbing or HVAC.');
  if (!state.emergencyCell) errs.push('Add the cell phone that should ring for a no-heat or burst-pipe emergency.');
  return errs;
}

function languageLabel(code) {
  if (code === 'es') return 'Spanish';
  if (code === 'both') return 'English and Spanish';
  return 'English';
}

function toAgentPatch(state) {
  const roleId = state.trade === 'hvac' ? 'hvac' : 'plumber';
  const role = agents.ROLES[roleId];
  const services = (state.services || []).join(', ');
  const knowledge = [
    `Trade: ${state.trade === 'hvac' ? 'HVAC' : 'Plumbing'}.`,
    state.city ? `Service area: ${state.city}.` : '',
    `Hours: ${state.hours}`,
    services ? `Services: ${services}.` : '',
    'Emergencies (no heat, burst pipe, flooding, sewage, gas smell, carbon monoxide) are transferred to the owner at any hour.',
    'Routine visits are booked into the requested window and the owner confirms by texting YES.',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    name: 'Phone receptionist',
    agentName: 'Alex',
    company: state.businessName,
    role: roleId,
    language: languageLabel(state.languages),
    languages: state.languages,
    goal: role.goal,
    captureFields: role.capture,
    knowledge,
    rules: 'Never quote a price that is not in the knowledge.\nNever tell an emergency caller to wait until morning.',
    emergencyCell: state.emergencyCell,
    transferNumber: state.emergencyCell,
    emergencyTransfer: true,
    bookJobs: true,
    businessHours: state.hours,
    services,
    greeting: 'Thanks for calling {{company}}, this is {{agent}}. How can I help you today?',
    allowEndCall: true,
  };
}

module.exports = { STEPS, SERVICES, DEFAULT_HOURS, blank, normalize, problems, toAgentPatch, languageLabel };
