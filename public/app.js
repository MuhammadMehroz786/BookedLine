// Voice Agent Factory dashboard: agents workspace, call logs, credentials. Vanilla JS, hash routing.
(function () {
  'use strict';

  // Role presets come from the server (/api/me): {id, label, group, desc, goal, capture}.
  const roleOf = (id) => (S.me?.roles || []).find((r) => r.id === id);
  const roleLabel = (a) => (a.role === 'custom' ? a.customRole || 'Custom role' : roleOf(a.role)?.label || a.role);
  function roleOptions(selected) {
    const groups = {};
    for (const r of S.me.roles) (groups[r.group] = groups[r.group] || []).push(r);
    const opt = (r) => `<option value="${esc(r.id)}" ${r.id === selected ? 'selected' : ''}>${esc(r.label)}</option>`;
    // Ungrouped roles (the custom option) render as plain options after the groups.
    return Object.entries(groups)
      .map(([g, list]) => (g ? `<optgroup label="${esc(g)}">${list.map(opt).join('')}</optgroup>` : list.map(opt).join('')))
      .join('');
  }
  const OUTCOME = {
    resolved: ['Resolved', 'ok'], message_taken: ['Message taken', 'accent'], appointment: ['Appointment', 'ok'],
    transferred: ['Transferred', 'accent'], follow_up_needed: ['Follow-up', 'warn'], not_interested: ['Not interested', ''],
    voicemail: ['Voicemail', ''], no_conversation: ['No conversation', ''], other: ['Other', ''],
  };
  const ENDED = {
    agent_ended: 'Agent ended', caller_hung_up: 'Caller hung up', transferred: 'Transferred', max_duration: 'Max duration',
    error: 'Error', model_closed: 'Model closed', model_error: 'Model error', busy: 'Busy', 'no-answer': 'No answer',
    failed: 'Failed', canceled: 'Canceled', hung_up_from_dashboard: 'Ended from dashboard', server_shutdown: 'Server restart', stream_error: 'Stream error', blocked: 'Blocked (spam)', voicemail: 'Left a voicemail', silence_timeout: 'Silence',
  };

  const S = { me: null, settings: null, agents: [], agentId: null, draft: null, saved: null, dirty: false, tab: 'model', numbers: null, preview: null, test: null, testLines: [], pollTimer: null, sim: { mode: 'inbound', name: '', notes: '', number: '', hd: true }, audioFmt: null };
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const main = $('#main');

  const loadingMarkup = `
    <div class="loading-page" aria-label="Loading workspace">
      <div class="skeleton skeleton-title"></div>
      <div class="skeleton skeleton-copy"></div>
      <div class="skeleton-card"><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div></div>
    </div>`;
  const showLoading = () => (main.innerHTML = loadingMarkup);

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const initials = (s) => (String(s || '?').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2) || '?').toUpperCase();
  const dur = (sec) => (sec == null ? '—' : `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`);
  const when = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };
  const icon = (name) => {
    const p = {
      plus: '<path d="M12 5v14M5 12h14"/>',
      phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2Z"/>',
      mic: '<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 11a7 7 0 0 1-14 0"/><path d="M12 18v3"/>',
      globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
      trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
      copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
      x: '<path d="M18 6 6 18M6 6l12 12"/>',
      out: '<path d="M7 17 17 7M8 7h9v9"/>',
      in: '<path d="M17 7 7 17M16 17H7V8"/>',
      web: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8"/>',
      search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
      check: '<path d="M20 6 9 17l-5-5"/>',
    }[name];
    return `<svg class="i" viewBox="0 0 24 24">${p}</svg>`;
  };

  async function api(path, opts = {}) {
    const r = await fetch('/api' + path, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: opts.body ? { 'content-type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    if (r.status === 401) {
      location.href = '/';
      throw new Error('Login required');
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
    return j;
  }

  let toastTimer;
  function toast(msg, bad) {
    $('.toast')?.remove();
    const t = document.createElement('div');
    t.className = 'toast' + (bad ? ' bad' : '');
    t.setAttribute('role', bad ? 'alert' : 'status');
    t.textContent = msg;
    document.body.appendChild(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), bad ? 6000 : 3000);
  }

  function copyText(text) {
    navigator.clipboard?.writeText(text).then(() => toast('Copied'), () => toast('Copy failed', true));
  }

  // ---------------------------------------------------------------- in-app dialogs (never browser alert/confirm/prompt)

  // Generic modal. Resolves with the input value (input mode), true (confirm mode), or null/false on cancel.
  function dialog({ title, message = '', label = '', value = '', placeholder = '', hint = '', okLabel = 'OK', cancelLabel = 'Cancel', danger = false, input = false, required = true }) {
    return new Promise((resolve) => {
      const bg = document.createElement('div');
      bg.className = 'modal-bg';
      bg.innerHTML = `
        <div class="modal dialog" role="dialog" aria-modal="true" aria-labelledby="dlgTitle">
          <form class="card-body stack" id="dlgForm">
            <div><h2 id="dlgTitle">${esc(title)}</h2>${message ? `<p class="muted small" style="margin-top:6px">${esc(message)}</p>` : ''}</div>
            ${input ? `<div class="field"><label for="dlgInput">${esc(label)}</label><input type="text" id="dlgInput" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off">${hint ? `<div class="hint">${esc(hint)}</div>` : ''}</div>` : ''}
            <div class="row" style="justify-content:flex-end">
              <button type="button" class="btn ghost" id="dlgCancel">${esc(cancelLabel)}</button>
              <button class="btn ${danger ? 'end' : 'primary'}" id="dlgOk">${esc(okLabel)}</button>
            </div>
          </form>
        </div>`;
      document.body.appendChild(bg);
      const field = $('#dlgInput', bg);
      const finish = (result) => {
        document.removeEventListener('keydown', onKey, true);
        bg.remove();
        resolve(result);
      };
      const cancel = () => finish(input ? null : false);
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          cancel();
        }
      };
      document.addEventListener('keydown', onKey, true);
      $('#dlgCancel', bg).onclick = cancel;
      bg.addEventListener('mousedown', (e) => e.target === bg && cancel());
      $('#dlgForm', bg).onsubmit = (e) => {
        e.preventDefault();
        if (!input) return finish(true);
        const v = field.value.trim();
        if (required && !v) {
          field.focus();
          field.classList.add('invalid');
          return;
        }
        finish(v);
      };
      setTimeout(() => (field ? (field.focus(), field.select()) : $('#dlgOk', bg).focus()), 0);
    });
  }
  const ask = (opts) => dialog({ ...opts, input: true });
  const confirmBox = (opts) => dialog(opts);

  // Shared with leads.js (Forms + CRM views).
  const VAF = (window.VAF = { views: {}, S, $, $$, esc, icon, api, toast, copyText, dur, when, main, ENDED, OUTCOME, ask, confirmBox, go: (h) => go(h), openCall: (id) => openCall(id), loadSettings: () => loadSettings() });

  // ---------------------------------------------------------------- routing

  function route() {
    clearInterval(S.pollTimer);
    const [view, id] = (location.hash.slice(1) || 'home').split('/');
    $$('.nav-item').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    closeNav();
    showLoading();
    let pending;
    if (view === 'calls') pending = renderCalls(id);
    else if (view === 'settings') pending = renderSettings();
    // Views registered by other scripts (leads.js: forms, crm).
    else if (VAF.views[view]) pending = VAF.views[view](id);
    else pending = renderAgents(id);
    return Promise.resolve(pending).catch((err) => {
      main.innerHTML = `<div class="page"><div class="notice bad">${esc(err.message)}</div></div>`;
    });
  }

  async function go(hash) {
    if (S.dirty && !(await confirmBox({ title: 'Discard unsaved changes?', message: 'You have changes that are not saved yet.', okLabel: 'Discard changes', cancelLabel: 'Keep editing', danger: true }))) return false;
    S.dirty = false;
    if (location.hash === '#' + hash) route();
    else location.hash = hash;
    return true;
  }

  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', (e) => {
    if (S.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  function closeNav() {
    document.body.classList.remove('nav-open');
    $('#openNav')?.setAttribute('aria-expanded', 'false');
  }
  function openNav() {
    document.body.classList.add('nav-open');
    $('#openNav')?.setAttribute('aria-expanded', 'true');
    setTimeout(() => $('.nav-item.on')?.focus(), 0);
  }
  // Desktop: collapse the sidebar to an icon rail so wide pages (forms, calls) get more room. Remembered per browser.
  function syncCollapse() {
    const on = document.documentElement.classList.contains('side-collapsed');
    const btn = $('#collapseNav');
    if (btn) {
      btn.setAttribute('aria-expanded', on ? 'false' : 'true');
      btn.setAttribute('aria-label', on ? 'Expand sidebar' : 'Collapse sidebar');
      btn.title = on ? 'Expand sidebar' : 'Collapse sidebar';
    }
    // Icon-only items still need a name on hover.
    document.querySelectorAll('.sidebar .nav-item').forEach((b) => { if (on) b.title = b.textContent.trim(); else b.removeAttribute('title'); });
  }
  $('#collapseNav')?.addEventListener('click', () => {
    const on = document.documentElement.classList.toggle('side-collapsed');
    try { localStorage.setItem('bl_sidebar', on ? 'collapsed' : 'open'); } catch {}
    syncCollapse();
  });
  syncCollapse();
  $('#openNav')?.addEventListener('click', openNav);
  $('#closeNav')?.addEventListener('click', closeNav);
  $('#navBackdrop')?.addEventListener('click', closeNav);
  document.addEventListener('keydown', (e) => e.key === 'Escape' && document.body.classList.contains('nav-open') && closeNav());
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
  $('#logout').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    location.href = '/login';
  });

  // ---------------------------------------------------------------- agents

  function setupStrip() {
    const st = S.settings;
    const hasAgent = S.agents.length > 0;
    const hasNumber = S.agents.some((a) => a.phoneNumber);
    const steps = [
      [st.openai.ownKey || st.openai.platformKey || st.openai.trial, 'OpenAI access', st.openai.ownKey ? `Your key ${st.openai.keyHint}` : st.openai.platformKey ? 'Platform key active' : st.openai.trial ? 'Free trial: 3 test calls an hour' : 'Add your API key', '#settings'],
      [hasAgent, 'Create an agent', 'From your website or scratch', null],
      [S.agents.some((x) => x.tested), 'Test in the browser', 'Simulated call, no Twilio needed', null],
      [st.twilio.connected && hasNumber, 'Go live on a number', st.twilio.connected ? 'Attach a Twilio number' : 'Connect Twilio when ready', st.twilio.connected ? null : '#settings'],
    ];
    if (steps.every((s) => s[0])) return '';
    return `<div class="card setup-card"><div class="setup">${steps
      .map(([done, t, d, href], i) => `<div class="s ${done ? 'done' : ''}"><div class="row nowrap"><span class="num">${done ? '✓' : i + 1}</span><b style="font-weight:500">${href && !done ? `<a href="${href}">${t}</a>` : t}</b></div><div class="muted tiny" style="margin:4px 0 0 28px">${d}</div></div>`)
      .join('')}</div></div>`;
  }

  async function renderAgents(id) {
    const [{ agents }] = await Promise.all([api('/agents'), S.settings ? null : loadSettings()]);
    S.agents = agents;
    if (!id && agents.length && window.innerWidth > 900) id = agents[0].id;
    S.agentId = agents.some((a) => a.id === id) ? id : null;

    main.innerHTML = `
      <div class="page-head">
        <div><h1>Your receptionist</h1><p>This is who answers the shop phone. Most owners only need the one created during setup.</p></div>
        <button class="btn ${agents.length ? 'primary' : ''}" id="newAgent">${icon('plus')} Create agent</button>
      </div>
      ${setupStrip()}
      <div class="workspace" ${setupStrip() ? 'style="min-height:auto"' : ''}>
        <div class="list-col">
          ${agents.length > 6 ? `<div class="search"><input type="text" id="agentSearch" placeholder="Search agents"></div>` : ''}
          <div id="agentList">${agentList(agents)}</div>
        </div>
        <div class="editor-col" id="editor"></div>
      </div>`;
    $('#newAgent').onclick = openCreate;
    $('#agentSearch')?.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      $('#agentList').innerHTML = agentList(agents.filter((a) => (a.name + a.company + a.agentName).toLowerCase().includes(q)));
    });
    $('#agentList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-id]');
      if (b) go('agents/' + b.dataset.id);
    });
    if (S.agentId) await openEditor(S.agentId);
    else
      $('#editor').innerHTML = `<div class="blank"><div><div class="ic">${icon('mic')}</div><h2>${agents.length ? 'Select an agent' : 'Create your first agent'}</h2><p class="muted small" style="margin:6px 0 16px;max-width:340px">Paste your website and we will draft the persona, greeting and knowledge base. You can edit everything.</p>${agents.length ? '' : `<button class="btn primary" id="blankNew">${icon('plus')} Create agent</button>`}</div></div>`;
    $('#blankNew') && ($('#blankNew').onclick = openCreate);
  }

  function agentList(list) {
    if (!list.length) return `<div class="empty">No agents yet</div>`;
    return list
      .map(
        (a) => `<button class="agent-row ${a.id === S.agentId ? 'on' : ''}" data-id="${a.id}">
          <span class="avatar">${esc(initials(a.agentName))}</span>
          <span class="grow"><div class="ell" style="font-weight:500">${esc(a.name)}</div><div class="sub ell">${a.phoneNumber ? esc(a.phoneNumber) : 'No number'} · ${esc(roleLabel(a))}</div></span>
        </button>`,
      )
      .join('');
  }

  async function openEditor(id) {
    const { agent, preview } = await api('/agents/' + id);
    S.saved = agent;
    S.draft = { ...agent };
    S.preview = preview;
    S.dirty = false;
    S.testLines = [];
    renderEditor();
    loadAgentCalls();
  }

  function renderEditor() {
    const a = S.draft;
    $('#editor').innerHTML = `
      <div class="editor-head">
        <span class="avatar" style="width:36px;height:36px">${esc(initials(a.agentName))}</span>
        <div class="grow">
          <div class="row" style="gap:8px"><h2 class="ell">${esc(a.name)}</h2>${a.phoneNumber ? `<span class="pill ok"><span class="d"></span>${esc(a.phoneNumber)}</span>` : `<span class="pill"><span class="d"></span>No number</span>`}</div>
          <div class="muted tiny mono" style="margin-top:2px">${esc(a.id)}</div>
        </div>
        <button class="btn ghost danger sm" id="delAgent" title="Delete agent">${icon('trash')}</button>
        <button class="btn ${S.dirty ? 'primary' : ''}" id="saveAgent" ${S.dirty ? '' : 'disabled'}>${S.dirty ? 'Save changes' : `${icon('check')} Saved`}</button>
      </div>
      <div class="editor-body">
        <div>
          <div class="tabs" id="tabs">
            ${[['model', 'Agent'], ['knowledge', 'Knowledge'], ['call', 'Call behaviour'], ['phone', 'Phone & webhooks'], ['prompt', 'Prompt']]
              .map(([k, l]) => `<button data-tab="${k}" class="${S.tab === k ? 'on' : ''}">${l}</button>`)
              .join('')}
          </div>
          <div id="tabBody" style="margin-top:16px"></div>
        </div>
        <div class="rail">${railHtml()}</div>
      </div>`;
    $('#tabs').onclick = (e) => {
      const b = e.target.closest('[data-tab]');
      if (!b) return;
      S.tab = b.dataset.tab;
      $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
      renderTab();
    };
    $('#saveAgent').onclick = saveAgent;
    $('#delAgent').onclick = deleteAgent;
    renderTab();
    bindRail();
  }

  const field = (k, label, html, hint) => `<div class="field"><label for="f_${k}">${label}</label>${html}${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  const input = (k, opts = {}) => `<input id="f_${k}" data-k="${k}" type="${opts.type || 'text'}" value="${esc(S.draft[k])}" placeholder="${esc(opts.ph || '')}" ${opts.attrs || ''}>`;
  const area = (k, opts = {}) => `<textarea id="f_${k}" data-k="${k}" class="${opts.cls || ''}" placeholder="${esc(opts.ph || '')}" rows="${opts.rows || 4}">${esc(S.draft[k])}</textarea>`;
  const select = (k, options) => `<select id="f_${k}" data-k="${k}">${options.map(([v, l]) => `<option value="${esc(v)}" ${String(S.draft[k]) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  const toggle = (k, title, desc, disabled) => `<div class="toggle"><div><div class="t">${title}</div><div class="d">${desc}</div></div><label class="switch" style="margin:0"><input type="checkbox" data-k="${k}" ${S.draft[k] ? 'checked' : ''} ${disabled ? 'disabled' : ''}><span></span></label></div>`;

  function renderTab() {
    const a = S.draft;
    const body = $('#tabBody');
    const t = S.tab;
    if (t === 'model') {
      body.innerHTML = `
        <div class="card"><div class="card-head"><div><h2>Identity</h2><p>Who the agent is and how it sounds.</p></div></div><div class="card-body">
          <div class="grid2">
            ${field('name', 'Agent label', input('name', { ph: 'Front desk' }), 'Only you see this.')}
            ${field('company', 'Business name', input('company', { ph: 'Acme Dental' }))}
          </div>
          <div class="grid2">
            ${field('agentName', 'Persona name', input('agentName', { ph: 'Alex' }))}
            ${field('voice', 'Voice', select('voice', S.me.voices.map((v) => [v, v[0].toUpperCase() + v.slice(1)])))}
          </div>
          ${field('role', 'Role', `<select id="f_role" data-k="role">${roleOptions(a.role)}</select>`, a.role === 'custom' ? 'Describe the role below. Picking a preset fills in a matching goal and details to collect.' : `The agent is ${esc(roleOf(a.role)?.desc || '')}.`)}
          ${a.role === 'custom' ? field('customRole', 'Custom role', input('customRole', { ph: 'a booking assistant for a boutique hotel who handles room and spa reservations' }), 'Completes the sentence "You are …". Be specific about who the agent is and what it handles.') : ''}
          <div class="field">${field('language', 'Language', input('language', { ph: 'English' }), 'The agent switches if the caller clearly speaks another language.')}</div>
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Conversation</h2><p>Use <span class="mono">{{agent}}</span>, <span class="mono">{{company}}</span> and, for outbound, <span class="mono">{{name}}</span>.</p></div></div><div class="card-body">
          ${field('greeting', 'Inbound greeting', input('greeting', { ph: 'Thanks for calling {{company}}, this is {{agent}}. How can I help?' }), `Preview: <span class="ink2">${esc(S.preview?.opening || '')}</span>`)}
          ${field('outboundGreeting', 'Outbound opener', input('outboundGreeting', { ph: 'Hi {{name}}, this is {{agent}} from {{company}}…' }), `Preview: <span class="ink2">${esc(S.preview?.outboundOpening || '')}</span>`)}
          ${field('goal', 'Goal', area('goal', { rows: 4, ph: 'Answer questions about our services and book a consultation. If they are not ready, take their name, number and best time to call back.' }), 'What a successful call looks like. This steers every turn.')}
        </div></div>`;
    } else if (t === 'knowledge') {
      body.innerHTML = `
        <div class="card"><div class="card-head"><div><h2>Knowledge base</h2><p>The only facts the agent is allowed to state.</p></div>
          </div><div class="card-body">
          <div class="field"><label>Import from a website</label><div class="copy"><input type="text" id="kWebsite" value="${esc(a.website || '')}" placeholder="emrgmedia.com"><button class="btn" id="reimport">${icon('globe')} Import</button></div><div class="hint">Reads up to 12 pages (home, about, team, contact, services…) and rewrites the knowledge below, including Company facts. Review it, then save.</div></div>
          ${field('knowledge', 'Business knowledge', area('knowledge', { cls: 'code', rows: 16, ph: 'Services, prices, hours, location, policies, FAQs…' }), `${(a.knowledge || '').length.toLocaleString()} / 20,000 characters`)}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Guardrails</h2><p>Hard rules the agent always follows.</p></div></div><div class="card-body">
          ${field('rules', 'Rules', area('rules', { rows: 5, ph: 'Never quote prices for custom work.\nNever give medical advice.\nAlways offer the next available appointment.' }))}
        </div></div>`;
      $('#reimport').onclick = reimport;
    } else if (t === 'call') {
      body.innerHTML = `
        <div class="card"><div class="card-head"><div><h2>Data capture</h2><p>Saved to the call log and sent to your webhook.</p></div></div><div class="card-body">
          ${field('captureFields', 'Details to collect', input('captureFields', { ph: 'name, phone number, reason for calling' }))}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Behaviour</h2></div></div><div class="card-body" style="padding-top:6px;padding-bottom:6px">
          ${toggle('allowEndCall', 'End call', 'The agent can hang up once the conversation is finished.')}
          ${toggle('webSearch', 'Web search', 'Let the backend model look things up on the web. Answers may go beyond your knowledge base.')}
          ${toggle('aiTexting', 'Answer texts', 'Customers who text your number get a reply from the receptionist: it answers questions, books visits and alerts you to emergencies. Uses your own OpenAI key.')}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Limits and handoff</h2></div></div><div class="card-body">
          <div class="grid2">
            ${field('transferNumber', 'Transfer to human', input('transferNumber', { type: 'tel', ph: '+14155550123' }), 'E.164 format. Leave empty to disable transfers.')}
            ${field('maxMinutes', 'Max call length (minutes)', input('maxMinutes', { type: 'number', attrs: 'min="1" max="60"' }))}
          </div>
          ${field('backupNumbers', 'If nobody answers, try', input('backupNumbers', { ph: '+14155550124, +14155550125' }), 'Up to 4 backup numbers, tried in order (20 seconds each). Whoever answers first hears who is calling and why before they are connected.')}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Recording and spam</h2></div></div><div class="card-body" style="padding-top:6px">
          ${toggle('recordCalls', 'Record calls', 'Phone calls are recorded so you can play them back. The greeting adds \u201cThis call may be recorded.\u201d')}
          ${toggle('blockAnonymous', 'Block hidden numbers', 'Reject calls with no caller ID before the receptionist answers. Most robocalls hide their number.')}
          ${field('blockedNumbers', 'Blocked numbers', area('blockedNumbers', { rows: 3, ph: '+14155550199' }), 'One per line. These calls are rejected, never page you and never get a text back. You can also block a number from any call.')}
          ${field('avgJobValue', 'Average job value ($)', input('avgJobValue', { type: 'number', attrs: 'min="0" step="10"' }), 'Used to estimate the revenue your receptionist books on the Today page.')}
        </div></div>`;
    } else if (t === 'phone') {
      body.innerHTML = `
        <div class="card"><div class="card-head"><div><h2>Phone number</h2><p>Inbound calls to this number are answered by this agent.</p></div></div><div class="card-body" id="numberBox">
          ${S.settings.twilio.connected ? '<div class="muted small">Loading your Twilio numbers…</div>' : `<div class="notice warn">Connect your Twilio account first. <a href="#settings">Open credentials</a></div>`}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Post-call webhook</h2><p>We POST the transcript, summary and captured details after every call.</p></div><button class="btn sm" id="testHook">Send test</button></div><div class="card-body">
          ${field('webhookUrl', 'Webhook URL', input('webhookUrl', { type: 'url', ph: 'https://hooks.zapier.com/… or Google Apps Script /exec' }), 'HTTPS only. Works with Zapier, Make, n8n, Apps Script or your own server.')}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Twilio endpoints</h2><p>Set automatically when you attach a number. Use these to wire a number manually.</p></div></div><div class="card-body stack-sm">
          ${copyRow('Voice webhook (POST)', a.webhooks.voiceUrl)}
          ${copyRow('Status callback (POST)', a.webhooks.statusUrl)}
        </div></div>`;
      $('#testHook').onclick = testWebhook;
      bindCopy(body);
      if (S.settings.twilio.connected) loadNumbers();
    } else if (t === 'prompt') {
      body.innerHTML = `
        <div class="card"><div class="card-head"><div><h2>Compiled system prompt</h2><p>What ${esc(S.me.models.live)} receives on an inbound call. Generated from your settings.</p></div><span class="pill mono">${esc(S.me.models.live)} → ${esc(S.me.models.delegate)}</span></div><div class="card-body stack">
          ${S.dirty ? '<div class="notice warn">Save to see your latest changes here.</div>' : ''}
          <pre class="prompt mono">${esc(S.preview?.prompt || '')}</pre>
          <div class="row small"><span class="muted">Tools:</span>${(S.preview?.tools || []).map((x) => `<span class="pill mono">${esc(x)}</span>`).join('')}</div>
        </div></div>`;
    }
    body.oninput = body.onchange = (e) => {
      const el = e.target.closest('[data-k]');
      if (!el) return;
      // Selects fire "input" then "change"; handle them once, on change.
      if (el.tagName === 'SELECT' && e.type === 'input') return;
      const prevRole = S.draft.role;
      S.draft[el.dataset.k] = el.type === 'checkbox' ? el.checked : el.value;
      if (el.dataset.k === 'role' && e.type === 'change') {
        // Swap in the new preset's goal and fields unless the user wrote their own.
        const was = roleOf(prevRole);
        const now = roleOf(S.draft.role);
        if (now && now.goal && (!S.draft.goal.trim() || S.draft.goal === was?.goal)) S.draft.goal = now.goal;
        if (now && now.capture && (!S.draft.captureFields.trim() || S.draft.captureFields === was?.capture)) S.draft.captureFields = now.capture;
        setTimeout(renderTab, 0);
      }
      if (!S.dirty) {
        S.dirty = true;
        const b = $('#saveAgent');
        b.disabled = false;
        b.classList.add('primary');
        b.textContent = 'Save changes';
      }
    };
  }

  const copyRow = (label, value) => `<div><label>${label}</label><div class="copy"><input type="text" readonly value="${esc(value)}"><button class="btn" data-copy="${esc(value)}" title="Copy">${icon('copy')}</button></div></div>`;
  function bindCopy(root) {
    $$('[data-copy]', root).forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
  }

  async function loadNumbers() {
    const box = $('#numberBox');
    try {
      if (!S.numbers) S.numbers = (await api('/twilio/numbers')).numbers;
      if (!box.isConnected) return;
      const a = S.draft;
      const usedBy = Object.fromEntries(S.agents.filter((x) => x.phoneNumberSid && x.id !== a.id).map((x) => [x.phoneNumberSid, x.name]));
      if (!S.numbers.length) {
        box.innerHTML = `<div class="notice">Your Twilio account has no phone numbers yet. Buy one in the <a href="https://console.twilio.com/us1/develop/phone-numbers/manage/search" target="_blank" rel="noopener">Twilio console</a>, then reload this tab.</div>`;
        return;
      }
      box.innerHTML = `
        <div class="row nowrap">
          <select id="numSel" class="grow">
            <option value="">No number</option>
            ${S.numbers.map((n) => `<option value="${n.sid}" ${n.sid === a.phoneNumberSid ? 'selected' : ''}>${esc(n.phoneNumber)}${n.friendlyName && n.friendlyName !== n.phoneNumber ? ' · ' + esc(n.friendlyName) : ''}${usedBy[n.sid] ? ' · used by ' + esc(usedBy[n.sid]) : ''}</option>`).join('')}
          </select>
          <button class="btn" id="numSave">Apply</button>
        </div>
        <div class="hint">Applying points the number's voice webhook at this agent. If it is used by another agent, it moves here.</div>`;
      $('#numSave').onclick = async () => {
        const btn = $('#numSave');
        btn.disabled = true;
        try {
          const { agent } = await api(`/agents/${a.id}/number`, { method: 'PUT', body: { numberSid: $('#numSel').value } });
          S.saved = { ...S.saved, phoneNumber: agent.phoneNumber, phoneNumberSid: agent.phoneNumberSid };
          Object.assign(S.draft, { phoneNumber: agent.phoneNumber, phoneNumberSid: agent.phoneNumberSid });
          S.agents = S.agents.map((x) => (x.id === agent.id ? { ...x, phoneNumber: agent.phoneNumber, phoneNumberSid: agent.phoneNumberSid } : x.phoneNumberSid === agent.phoneNumberSid && agent.phoneNumberSid ? { ...x, phoneNumber: '', phoneNumberSid: '' } : x));
          $('#agentList').innerHTML = agentList(S.agents);
          toast(agent.phoneNumber ? `${agent.phoneNumber} now rings ${agent.name}` : 'Number detached');
          renderEditor();
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      };
    } catch (err) {
      if (box.isConnected) box.innerHTML = `<div class="notice bad">${esc(err.message)}</div>`;
    }
  }

  async function saveAgent() {
    const btn = $('#saveAgent');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      const { agent } = await api('/agents/' + S.draft.id, { method: 'PUT', body: S.draft });
      S.dirty = false;
      S.agents = S.agents.map((x) => (x.id === agent.id ? agent : x));
      $('#agentList').innerHTML = agentList(S.agents);
      const keepTab = S.tab;
      await openEditor(agent.id);
      S.tab = keepTab;
      toast('Agent saved');
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = 'Save changes';
    }
  }

  async function deleteAgent() {
    if (!(await confirmBox({ title: `Delete ${S.draft.name}?`, message: 'All of its call logs are deleted too, and its Twilio number is detached. This cannot be undone.', okLabel: 'Delete agent', danger: true }))) return;
    try {
      await api('/agents/' + S.draft.id, { method: 'DELETE' });
      S.dirty = false;
      toast('Agent deleted');
      go('agents');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function testWebhook() {
    if (S.dirty) return toast('Save the webhook URL first', true);
    try {
      const r = await api(`/agents/${S.draft.id}/test-webhook`, { method: 'POST', body: {} });
      toast(r.ok ? `Webhook delivered (HTTP ${r.status})` : `Webhook answered HTTP ${r.status}`, !r.ok);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function reimport() {
    const url = $('#kWebsite').value.trim();
    if (!url) {
      $('#kWebsite').focus();
      return toast('Enter the website to import from', true);
    }
    const btn = $('#reimport');
    btn.disabled = true;
    btn.textContent = 'Reading…';
    try {
      const { draft, pagesRead } = await api('/agents/draft', { body: { website: url, role: S.draft.role, goal: S.draft.goal } });
      S.draft.knowledge = draft.knowledge;
      S.draft.website = url;
      if (!S.draft.rules) S.draft.rules = draft.rules;
      S.dirty = true;
      renderEditor();
      toast(`Imported from ${pagesRead} pages. Review and save.`);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.innerHTML = `${icon('globe')} Import`;
    }
  }

  // ---- rail: test call + outbound + recent

  function railHtml() {
    const a = S.draft;
    const live = !!S.test;
    return `
      <div class="card">
        <div class="card-head"><div><h2>Test call</h2><p>A simulated phone call in your browser. No Twilio needed.</p></div><span class="pill ${live ? 'ok live' : ''}" id="testPill"><span class="d"></span>${live ? 'Live' : 'Idle'}</span></div>
        <div class="card-body">
          ${simHtml(live)}
          <div class="talk"><div class="orb ${live ? 'live' : ''}" id="orb"><div class="core"></div></div><div class="muted small" id="testStatus">${live ? 'Live' : S.dirty ? 'Unsaved changes are not used until you save' : 'Uses the saved version of this agent'}</div></div>
          <button class="btn ${live ? 'end' : 'primary'} block lg" id="testBtn">${live ? 'End call' : `${icon('mic')} Start test call`}</button>
          <div class="transcript" id="testLog" style="margin-top:14px">${testLinesHtml()}</div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Real phone call</h2><p>${a.phoneNumber ? `Dials out from ${esc(a.phoneNumber)} via Twilio` : 'Needs Twilio and an attached number'}</p></div></div>
        <div class="card-body">
          <div class="grid2">
            <div class="field"><label>Phone number</label><input type="tel" id="obTo" placeholder="+14155550123"></div>
            <div class="field"><label>Contact name</label><input type="text" id="obName" placeholder="Sam"></div>
          </div>
          <div class="field"><label>Context for this call</label><textarea id="obNotes" rows="2" style="min-height:64px" placeholder="Following up on their quote request from Monday"></textarea></div>
          <button class="btn primary block" id="obCall" style="margin-top:14px" ${a.phoneNumber ? '' : 'disabled'}>${icon('phone')} Place call</button>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Recent calls</h2><a class="small" href="#calls">View all</a></div>
        <div id="recent"><div class="empty">Loading…</div></div>
      </div>`;
  }

  // Which phone call the browser test simulates. Locked while a call is live.
  function simHtml(live) {
    const m = S.sim.mode;
    if (live) {
      return `<div class="notice"><span>Simulating ${m === 'outbound' ? `an outbound call to <b>${esc(S.sim.name || 'a contact')}</b>` : 'an inbound call from a customer'}. Speak as the ${m === 'outbound' ? 'person being called' : 'caller'}. Headphones recommended.</span></div>
        <div class="row small muted" style="margin-top:10px" id="fmtLine">${fmtText()}</div>`;
    }
    return `
      <div class="tabs" id="simMode" style="width:100%">
        <button data-mode="inbound" class="${m === 'inbound' ? 'on' : ''}" style="flex:1">Inbound call</button>
        <button data-mode="outbound" class="${m === 'outbound' ? 'on' : ''}" style="flex:1">Outbound call</button>
      </div>
      ${m === 'outbound'
        ? `<div class="grid2"><div class="field"><label>Contact name</label><input type="text" data-sim="name" value="${esc(S.sim.name)}" placeholder="Sam"></div><div class="field"><label>Their number</label><input type="tel" data-sim="number" value="${esc(S.sim.number)}" placeholder="+14155550123"></div></div>
           <div class="field"><label>Context for this call</label><textarea data-sim="notes" rows="2" style="min-height:56px" placeholder="Following up on their quote request from Monday">${esc(S.sim.notes)}</textarea></div>
           <div class="hint">You play the person being called. The agent opens with your outbound opener.</div>`
        : `<div class="field"><label>Caller ID <span class="muted">(optional)</span></label><input type="tel" data-sim="number" value="${esc(S.sim.number)}" placeholder="+14155550123"></div>
           <div class="hint">You play a customer calling ${esc(S.draft.phoneNumber || 'the business')}. The agent answers with your inbound greeting.</div>`}
      `;
  }

  function fmtText() {
    const f = S.audioFmt;
    if (!f) return 'Negotiating audio…';
    return f.kind === 'pcm' ? `HD audio · 16-bit PCM · ${f.rate / 1000} kHz` : `Phone audio · G.711 μ-law · ${f.rate / 1000} kHz (HD not available, fell back)`;
  }

  function toolText(name, args) {
    if (name === 'save_details') return 'Saved details: ' + (Object.entries(args).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' · ') || '(empty)');
    if (name === 'end_call') return 'Ending the call' + (args.reason ? ` (${args.reason})` : '');
    if (name === 'transfer_call') return `Transferring to ${S.draft.transferNumber || 'a human'} (simulated, not dialled)`;
    return name + ' ' + JSON.stringify(args);
  }

  function testLinesHtml() {
    if (!S.testLines.length) return '';
    const who = (r) => (r === 'agent' ? esc(S.draft.agentName) : r === 'tool' ? 'Tool' : 'You');
    return S.testLines.map((l) => `<div class="msg ${l.role}"><div class="who">${who(l.role)}</div><div class="t">${esc(l.text)}</div></div>`).join('');
  }

  function drawTestLog() {
    const log = $('#testLog');
    if (!log) return;
    log.innerHTML = testLinesHtml();
    log.scrollTop = log.scrollHeight;
  }

  function bindRail() {
    $('#testBtn').onclick = toggleTest;
    const sm = $('#simMode');
    if (sm) {
      sm.onclick = (e) => {
        const b = e.target.closest('[data-mode]');
        if (!b || S.sim.mode === b.dataset.mode) return;
        S.sim.mode = b.dataset.mode;
        $('.rail').innerHTML = railHtml();
        bindRail();
        loadAgentCalls();
      };
    }
    $$('[data-sim]').forEach((el) => (el.oninput = () => (S.sim[el.dataset.sim] = el.value)));
    $('#obCall').onclick = placeCall;
  }

  async function toggleTest() {
    if (S.test) {
      S.test.hangup();
      return;
    }
    if (!window.isSecureContext) return toast('Microphone access needs https (or localhost)', true);
    S.testLines = [];
    S.audioFmt = null;
    const agentId = S.draft.id;
    const ui = () => $('#testBtn') && S.draft.id === agentId;
    const setStatus = (t) => ui() && ($('#testStatus').textContent = t);
    try {
      $('#testBtn').disabled = true;
      setStatus('Requesting microphone…');
      S.test = await window.startTestCall(agentId, {
        onStatus: setStatus,
        onTranscript: (role, text, index) => {
          // One line per speaker turn; overlapping turns update in place.
          const line = S.testLines.find((l) => l.index === index);
          if (line) line.text = text;
          else S.testLines.push({ role, text, index });
          if (ui()) drawTestLog();
        },
        onFormat: (fmt) => {
          S.audioFmt = fmt;
          const el = $('#fmtLine');
          if (el && ui()) el.textContent = fmtText();
        },
        onTool: (name, args) => {
          S.testLines.push({ role: 'tool', text: toolText(name, args) });
          if (ui()) drawTestLog();
        },
        onLevel: (lv) => ui() && $('#orb').style.setProperty('--lv', String(1 + Math.min(lv * 2.2, 0.45))),
        onEnd: (reason) => {
          S.test = null;
          if (ui()) {
            $('.rail').innerHTML = railHtml();
            bindRail();
            $('#testStatus').textContent = `Call ended: ${reason}`;
            drawTestLog();
          }
          S.agents = S.agents.map((x) => (x.id === agentId ? { ...x, tested: true } : x));
          loadAgentCalls();
        },
      }, { ...S.sim });
      $('.rail').innerHTML = railHtml();
      bindRail();
      setStatus('Connecting…');
    } catch (err) {
      S.test = null;
      toast(err.name === 'NotAllowedError' ? 'Microphone permission was denied' : err.message, true);
      $('#testBtn').disabled = false;
      setStatus('Could not start');
    }
  }

  async function placeCall() {
    const btn = $('#obCall');
    if (S.dirty) return toast('Save your changes before calling', true);
    btn.disabled = true;
    try {
      const { call } = await api(`/agents/${S.draft.id}/call`, { body: { to: $('#obTo').value, name: $('#obName').value, notes: $('#obNotes').value } });
      toast(`Calling ${call.to}…`);
      loadAgentCalls();
      setTimeout(loadAgentCalls, 8000);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function loadAgentCalls() {
    const id = S.draft?.id;
    if (!id) return;
    try {
      const { calls } = await api('/calls?agentId=' + encodeURIComponent(id));
      const box = $('#recent');
      if (!box || S.draft?.id !== id) return;
      box.innerHTML = calls.length
        ? `<div class="table-wrap"><table><tbody>${calls
            .slice(0, 6)
            .map((c) => `<tr data-call="${c.id}"><td>${dirIcon(c.direction)}</td><td class="ell" style="max-width:130px">${esc(callLabel(c))}</td><td class="muted">${dur(c.durationSec)}</td><td class="muted small">${when(c.created_at)}</td></tr>`)
            .join('')}</tbody></table></div>`
        : `<div class="empty">No calls yet</div>`;
      box.onclick = (e) => {
        const r = e.target.closest('[data-call]');
        if (r) openCall(r.dataset.call);
      };
    } catch {}
  }

  const callLabel = (c) => (c.direction === 'web' ? `Test · ${c.simulate === 'outbound' ? 'outbound' : 'inbound'}` : c.direction === 'outbound' ? c.to : c.from);
  const dirIcon = (d) => `<span class="muted" title="${d}">${icon(d === 'outbound' ? 'out' : d === 'inbound' ? 'in' : 'web')}</span>`;

  // ---- create agent

  function openCreate() {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    let mode = 'website';
    bg.innerHTML = `
      <div class="modal">
        <div class="card-head"><div><h2>Create agent</h2><p>You can change everything afterwards.</p></div><button class="btn ghost sm" data-close>${icon('x')}</button></div>
        <form class="card-body stack" id="createForm">
          <div class="choice" id="modeChoice">
            <button type="button" data-mode="website" class="on"><div class="row nowrap" style="gap:8px">${icon('globe')}<b style="font-weight:500">From website</b></div><div class="d">We read your site and draft the knowledge base.</div></button>
            <button type="button" data-mode="blank"><div class="row nowrap" style="gap:8px">${icon('plus')}<b style="font-weight:500">Start blank</b></div><div class="d">Write the details yourself.</div></button>
          </div>
          <div class="field" id="wsField"><label>Website</label><input type="text" id="cWebsite" placeholder="acmedental.com"></div>
          <div class="field hidden" id="coField"><label>Business name</label><input type="text" id="cCompany" placeholder="Acme Dental"></div>
          <div class="field"><label>Role</label><select id="cRole">${roleOptions('event_manager')}</select><div class="hint" id="cRoleDesc"></div></div>
          <div class="field hidden" id="cCustomField"><label>Describe the role</label><input type="text" id="cCustom" placeholder="a booking assistant for a boutique hotel who handles room and spa reservations"></div>
          <div class="field"><label>What should it achieve? <span class="muted">(optional, the role fills in a default)</span></label><textarea id="cGoal" rows="3" placeholder=""></textarea></div>
          <div class="notice bad hidden" id="cErr"></div>
          <div class="row" style="justify-content:flex-end"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary" id="cGo">Create agent</button></div>
        </form>
      </div>`;
    document.body.appendChild(bg);
    const close = () => bg.remove();
    $$('[data-close]', bg).forEach((b) => (b.onclick = close));
    bg.addEventListener('mousedown', (e) => e.target === bg && close());
    $('#modeChoice', bg).onclick = (e) => {
      const b = e.target.closest('[data-mode]');
      if (!b) return;
      mode = b.dataset.mode;
      $$('#modeChoice button', bg).forEach((x) => x.classList.toggle('on', x === b));
      $('#wsField', bg).classList.toggle('hidden', mode !== 'website');
      $('#coField', bg).classList.toggle('hidden', mode !== 'blank');
    };
    const syncRole = () => {
      const r = roleOf($('#cRole', bg).value);
      const custom = $('#cRole', bg).value === 'custom';
      $('#cCustomField', bg).classList.toggle('hidden', !custom);
      $('#cRoleDesc', bg).textContent = custom ? 'Type your own role below.' : `The agent is ${r?.desc || ''}.`;
      $('#cGoal', bg).placeholder = custom ? 'What a successful call looks like.' : r?.goal || '';
    };
    $('#cRole', bg).onchange = syncRole;
    syncRole();
    $('#cWebsite', bg).focus();
    $('#createForm', bg).onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('#cGo', bg);
      const err = $('#cErr', bg);
      err.classList.add('hidden');
      btn.disabled = true;
      const role = $('#cRole', bg).value;
      const customRole = role === 'custom' ? $('#cCustom', bg).value.trim() : '';
      const preset = roleOf(role);
      const goal = $('#cGoal', bg).value.trim();
      const roleFields = { role, customRole, captureFields: preset?.capture || undefined };
      try {
        let body;
        if (role === 'custom' && !customRole) throw new Error('Describe the custom role');
        if (mode === 'website') {
          const website = $('#cWebsite', bg).value.trim();
          if (!website) throw new Error('Enter your website');
          btn.textContent = 'Reading website…';
          const { draft } = await api('/agents/draft', { body: { website, role, customRole, goal } });
          body = { ...draft, ...roleFields, name: draft.company || website, website, goal: goal || draft.goal || preset?.goal };
        } else {
          const company = $('#cCompany', bg).value.trim();
          if (!company) throw new Error('Enter the business name');
          body = { ...roleFields, name: company, company, goal: goal || preset?.goal || '' };
        }
        btn.textContent = 'Creating…';
        const { agent } = await api('/agents', { body });
        close();
        S.tab = 'model';
        go('agents/' + agent.id);
        toast('Agent created. Review it, then start a test call.');
      } catch (ex) {
        err.textContent = ex.message;
        err.classList.remove('hidden');
        btn.disabled = false;
        btn.textContent = 'Create agent';
      }
    };
  }

  // ---------------------------------------------------------------- calls

  async function renderCalls(openId) {
    if (!S.agents.length) S.agents = (await api('/agents')).agents;
    main.innerHTML = `
      <div class="page-head">
        <div><h1>Calls</h1><p>Every call, in plain language. Open one to read the transcript.</p></div>
        <div class="row">
          <select id="agentFilter" style="width:220px"><option value="">All agents</option>${S.agents.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select>
        </div>
      </div>
      <div class="page"><div id="stats"></div><div class="card"><div id="callTable"><div class="empty">Loading…</div></div></div></div>`;
    const load = async () => {
      const agentId = $('#agentFilter')?.value;
      if (agentId === undefined) return;
      const { calls } = await api('/calls' + (agentId ? '?agentId=' + encodeURIComponent(agentId) : ''));
      drawCalls(calls);
    };
    $('#agentFilter').onchange = load;
    await load();
    S.pollTimer = setInterval(load, 6000);
    if (openId) openCall(openId);
  }

  function drawCalls(calls) {
    const real = calls.filter((c) => c.direction !== 'web');
    const talked = real.filter((c) => c.durationSec);
    const avg = talked.length ? talked.reduce((s, c) => s + c.durationSec, 0) / talked.length : null;
    const today = real.filter((c) => new Date(c.created_at).toDateString() === new Date().toDateString()).length;
    const live = calls.filter((c) => c.live).length;
    $('#stats').innerHTML = `<div class="stats">
      <div class="card stat"><div class="muted small">Phone calls</div><div class="n">${real.length}</div></div>
      <div class="card stat"><div class="muted small">Today</div><div class="n">${today}</div></div>
      <div class="card stat"><div class="muted small">Avg. duration</div><div class="n">${dur(avg)}</div></div>
      <div class="card stat"><div class="muted small">Live now</div><div class="n" style="${live ? 'color:var(--ok)' : ''}">${live}</div></div>
    </div>`;
    if (!calls.length) {
      $('#callTable').innerHTML = `<div class="blank"><div><div class="ic">${icon('phone')}</div><h2>No calls yet</h2><p class="muted small" style="margin-top:6px">Start a browser test or call your agent's number.</p></div></div>`;
      return;
    }
    $('#callTable').innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th></th><th>Started</th><th>Agent</th><th>Number</th><th>Duration</th><th>Outcome</th><th>Ended</th><th>Summary</th></tr></thead>
      <tbody>${calls
        .map(
          (c) => `<tr data-call="${c.id}">
            <td>${dirIcon(c.direction)}</td>
            <td>${when(c.created_at)}</td>
            <td>${esc(c.agentName || '')}</td>
            <td class="mono">${esc(callLabel(c))}</td>
            <td>${c.live ? '<span class="pill ok live"><span class="d"></span>Live</span>' : dur(c.durationSec)}</td>
            <td>${outcomePill(c.outcome)}</td>
            <td class="muted">${esc(ENDED[c.endedReason] || c.endedReason || statusText(c))}</td>
            <td class="wrap ell" style="max-width:340px">${esc(c.summary || '')}</td>
          </tr>`,
        )
        .join('')}</tbody></table></div>`;
    $('#callTable').onclick = (e) => {
      const r = e.target.closest('[data-call]');
      if (r) openCall(r.dataset.call);
    };
  }

  const statusText = (c) => (c.status === 'dialing' || c.status === 'ringing' ? 'Ringing…' : c.status || '');
  function outcomePill(o) {
    if (!o) return '<span class="muted">—</span>';
    const [label, cls] = OUTCOME[o] || [o, ''];
    return `<span class="pill ${cls}"><span class="d"></span>${esc(label)}</span>`;
  }

  async function openCall(id) {
    $('.drawer-bg')?.remove();
    $('.drawer')?.remove();
    const bg = document.createElement('div');
    bg.className = 'drawer-bg';
    const dr = document.createElement('div');
    dr.className = 'drawer';
    dr.innerHTML = '<div class="empty">Loading…</div>';
    document.body.append(bg, dr);
    const close = () => {
      bg.remove();
      dr.remove();
      clearInterval(timer);
    };
    bg.onclick = close;
    let timer;
    const draw = async () => {
      const { call: c } = await api('/calls/' + id);
      const cap = Object.entries(c.captured || {}).filter(([, v]) => v);
      const lines = c.transcript || [];
      dr.innerHTML = `
        <div class="card-head">
          <div class="row nowrap" style="gap:10px">${dirIcon(c.direction)}<div><h2>${esc(c.direction === 'web' ? `Test call · simulated ${c.simulate === 'outbound' ? 'outbound' : 'inbound'}` : c.direction === 'outbound' ? `Outbound to ${c.to}` : `Inbound from ${c.from}`)}</h2><p>${esc(c.agentName || '')} · ${when(c.created_at)}</p></div></div>
          <div class="row">${c.live ? `<button class="btn end sm" id="hang">End call</button>` : ''}<button class="btn ghost sm" id="closeDr">${icon('x')}</button></div>
        </div>
        <div class="card-body stack">
          ${c.lastError ? `<div class="notice bad">${esc(c.lastError)}</div>` : ''}
          ${c.analysis?.summary ? `<div class="card card-pad stack-sm"><div class="row spread"><h3>Summary</h3>${outcomePill(c.analysis.outcome)}</div><p class="ink2">${esc(c.analysis.summary)}</p>${c.analysis.followUp ? `<p class="small"><span class="muted">Next step:</span> ${esc(c.analysis.followUp)}</p>` : ''}</div>` : c.live ? '<div class="notice accent">Call in progress. The transcript updates every few seconds.</div>' : ''}
          <dl class="kv">
            <dt>Status</dt><dd>${c.live ? '<span class="pill ok live"><span class="d"></span>Live</span>' : esc(ENDED[c.endedReason] || c.endedReason || statusText(c) || '—')}${c.spam ? ' <span class="pill warn"><span class="d"></span>Spam</span>' : ''}${c.voicemail ? ' <span class="pill"><span class="d"></span>Voicemail</span>' : ''}${c.transferMissed ? ' <span class="pill bad"><span class="d"></span>Transfer not answered</span>' : ''}</dd>
            <dt>Duration</dt><dd>${dur(c.durationSec)}</dd>
            ${c.direction !== 'web' ? `<dt>From</dt><dd class="mono">${esc(c.from)}</dd><dt>To</dt><dd class="mono">${esc(c.to)}</dd>` : ''}
            ${c.contact?.name || c.contact?.notes ? `<dt>Contact</dt><dd>${esc([c.contact.name, c.contact.notes].filter(Boolean).join(' — '))}</dd>` : ''}
            ${c.transferredTo ? `<dt>Transferred</dt><dd class="mono">${esc(c.transferredTo)}</dd>` : ''}
            ${c.analysis?.sentiment ? `<dt>Sentiment</dt><dd>${esc(c.analysis.sentiment)}</dd>` : ''}
            ${c.model ? `<dt>Model</dt><dd class="mono">${esc(c.model)} · ${esc(c.voice || '')}</dd>` : ''}
            ${c.callSid ? `<dt>Call SID</dt><dd class="mono">${esc(c.callSid)}</dd>` : ''}
            ${c.webhook ? `<dt>Webhook</dt><dd>${c.webhook.ok ? '<span class="pill ok"><span class="d"></span>Delivered</span>' : `<span class="pill bad"><span class="d"></span>${esc(c.webhook.error || 'HTTP ' + c.webhook.status)}</span>`}</dd>` : ''}
          </dl>
          ${cap.length ? `<div><h3 style="margin-bottom:8px">Captured details</h3><dl class="kv">${cap.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>` : ''}
          ${c.hasRecording ? `<div><h3 style="margin-bottom:8px">Recording</h3><audio controls preload="none" style="width:100%" src="/api/calls/${esc(c.id)}/recording"></audio></div>` : c.direction !== 'web' && !c.live ? '<div class="muted small">No recording. Turn on call recording on the receptionist\u2019s Call tab.</div>' : ''}
          ${c.transferWhisper ? `<div class="small"><span class="muted">Owner heard before connecting:</span> ${esc(c.transferWhisper)}</div>` : ''}
          ${c.direction === 'inbound' && c.from && !c.blocked ? `<div class="row"><button class="btn sm ghost danger" id="blockNum" type="button">Block ${esc(c.from)}</button><span class="muted tiny">Future calls from this number are rejected before the receptionist answers.</span></div>` : ''}
          <div><h3 style="margin-bottom:10px">Transcript</h3>
            <div class="transcript tall">${lines.length ? lines.map((l) => `<div class="msg ${l.role}"><div class="who">${l.role === 'agent' ? 'Agent' : 'Caller'}<div class="ts">${dur(l.at / 1000)}</div></div><div class="t">${esc(l.text)}</div></div>`).join('') : '<div class="empty">No transcript captured</div>'}</div>
          </div>
        </div>`;
      $('#closeDr', dr).onclick = close;
      $('#blockNum', dr) && ($('#blockNum', dr).onclick = async () => {
        if (!(await confirmBox({ title: `Block ${c.from}?`, message: 'Calls from this number will be rejected. You can unblock it on the receptionist\u2019s Call tab.', okLabel: 'Block number', danger: true }))) return;
        await api(`/calls/${c.id}/block`, { body: {} }).then(() => toast('Number blocked')).catch((e) => toast(e.message, true));
        draw();
      });
      $('#hang', dr) && ($('#hang', dr).onclick = async () => {
        await api(`/calls/${c.id}/hangup`, { body: {} }).catch((e) => toast(e.message, true));
        setTimeout(draw, 1200);
      });
      if (!c.live && !(c.status === 'completed' && !c.analysis)) clearInterval(timer);
    };
    await draw().catch((e) => (dr.innerHTML = `<div class="card-body"><div class="notice bad">${esc(e.message)}</div></div>`));
    timer = setInterval(() => (dr.isConnected ? draw().catch(() => {}) : clearInterval(timer)), 4000);
  }

  // ---------------------------------------------------------------- settings

  async function loadSettings() {
    S.settings = await api('/settings');
  }

  async function renderSettings() {
    await loadSettings();
    const st = S.settings;
    const themeSetting = window.VAFTheme?.get() || 'system';
    main.innerHTML = `
      <div class="page-head"><div><h1>Settings</h1><p>How the phone line, the AI, and Jobber are connected. Your agency can provide these for you.</p></div></div>
      <div class="page" style="max-width:820px">
        ${st.twilio.platform ? '<div class="notice">Your agency already provides the phone account. Add keys here only if this shop should use its own Twilio account.</div>' : ''}
        ${st.openai.agencyKey && !st.openai.ownKey ? '<div class="notice">Your agency pays for the AI on calls. You can still paste your own OpenAI key if you want to.</div>' : ''}
        <div class="card">
          <div class="card-head"><div><h2>Jobber</h2><p>Routine jobs are created in Jobber. The owner confirms the time by texting YES.</p></div>${st.jobber?.connected ? '<span class="pill ok"><span class="d"></span>Connected</span>' : '<span class="pill"><span class="d"></span>Not connected yet</span>'}</div>
          <div class="card-body">
            ${st.jobber?.configured ? `<a class="btn primary" href="/api/jobber/connect">Connect Jobber</a>` : '<p class="hint">This server does not have Jobber app credentials yet. Bookings are saved here and sent to Jobber once an admin adds JOBBER_CLIENT_ID and JOBBER_CLIENT_SECRET.</p>'}
            ${st.jobber?.connected ? '<div class="row" style="margin-top:12px"><button class="btn ghost danger" id="jobberOff" type="button">Disconnect Jobber</button></div>' : ''}
          </div>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>Appearance</h2><p>Use your device preference or choose a theme for this browser.</p></div><span class="pill accent">Local preference</span></div>
          <div class="card-body">
            <div class="choice theme-picker" role="radiogroup" aria-label="Color theme">
              <button type="button" data-theme-choice="system" class="${themeSetting === 'system' ? 'on' : ''}" role="radio" aria-checked="${themeSetting === 'system'}">
                <span class="theme-icon"><svg class="i" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3"/></svg></span>
                <strong>System</strong><span class="d">Follows your device</span>
              </button>
              <button type="button" data-theme-choice="light" class="${themeSetting === 'light' ? 'on' : ''}" role="radio" aria-checked="${themeSetting === 'light'}">
                <span class="theme-icon"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.66 6.34l1.41-1.41"/></svg></span>
                <strong>Light</strong><span class="d">Bright and crisp</span>
              </button>
              <button type="button" data-theme-choice="dark" class="${themeSetting === 'dark' ? 'on' : ''}" role="radio" aria-checked="${themeSetting === 'dark'}">
                <span class="theme-icon"><svg class="i" viewBox="0 0 24 24"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5 8.5 8.5 0 1 0 20.5 14.2Z"/></svg></span>
                <strong>Dark</strong><span class="d">Low-light comfort</span>
              </button>
            </div>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>Twilio</h2><p>Your numbers, your billing. We use it to answer and place calls.</p></div>
            ${st.twilio.connected ? `<span class="pill ok"><span class="d"></span>Connected${st.twilio.friendlyName ? ' · ' + esc(st.twilio.friendlyName) : ''}</span>` : '<span class="pill warn"><span class="d"></span>Not connected</span>'}</div>
          <form class="card-body" id="twForm">
            <div class="grid2">
              <div class="field"><label>Account SID</label><input type="text" id="twSid" class="mono" placeholder="AC…" value="${esc(st.twilio.accountSid)}" autocomplete="off"></div>
              <div class="field"><label>Auth Token</label><input type="password" id="twToken" placeholder="${st.twilio.connected ? esc(st.twilio.tokenHint) + ' (saved)' : '32 characters'}" autocomplete="off"></div>
            </div>
            <div class="hint">Find both on the <a href="https://console.twilio.com/" target="_blank" rel="noopener">Twilio console</a> home page. The Auth Token also verifies that webhooks really come from Twilio.</div>
            <div class="row" style="margin-top:16px;justify-content:flex-end">
              ${st.twilio.connected ? '<button type="button" class="btn ghost danger" id="twOff">Disconnect</button>' : ''}
              <button class="btn" id="twSave">${st.twilio.connected ? 'Update' : 'Verify and connect'}</button>
            </div>
          </form>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>OpenAI</h2><p>Needs access to ${esc(S.me.models.live)} and ${esc(S.me.models.delegate)}.</p></div>
            ${st.openai.ownKey ? `<span class="pill ok"><span class="d"></span>Your key · ${esc(st.openai.keyHint)}</span>` : st.openai.platformKey ? '<span class="pill accent"><span class="d"></span>Platform key</span>' : st.openai.trial ? '<span class="pill accent"><span class="d"></span>Free trial</span>' : '<span class="pill warn"><span class="d"></span>Required</span>'}</div>
          <form class="card-body" id="oaForm">
            <div class="field"><label>API key ${st.openai.platformKey ? '<span class="muted">(optional)</span>' : ''}</label><input type="password" id="oaKey" class="mono" placeholder="${st.openai.ownKey ? esc(st.openai.keyHint) + ' (saved)' : 'sk-…'}" autocomplete="off"></div>
            <div class="hint">${st.openai.platformKey ? 'Calls use the platform key unless you add your own. Your key is billed to your OpenAI account.' : st.openai.trial ? 'Until you add a key, you get free browser test calls (3 an hour, up to 3 minutes each), website imports and call summaries on us. Real phone calls need your own key.' : 'Used for your calls, website imports and call summaries, billed to your OpenAI account. Create one at platform.openai.com/api-keys.'}</div>
            <div class="row" style="margin-top:16px;justify-content:flex-end">
              ${st.openai.ownKey ? '<button type="button" class="btn ghost danger" id="oaOff">Remove key</button>' : ''}
              <button class="btn">Verify and save</button>
            </div>
          </form>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>GoHighLevel</h2><p>Form leads and follow-up call results are pushed to your sub-account as contacts, tags and notes.</p></div>
            ${st.ghl.connected ? `<span class="pill ok"><span class="d"></span>Connected · ${esc(st.ghl.tokenHint)}</span>` : '<span class="pill"><span class="d"></span>Not connected</span>'}</div>
          <form class="card-body" id="ghlForm">
            <div class="grid2">
              <div class="field"><label>Private Integration token</label><input type="password" id="ghlToken" class="mono" placeholder="${st.ghl.connected ? esc(st.ghl.tokenHint) + ' (saved)' : 'pit-…'}" autocomplete="off"></div>
              <div class="field"><label>Location ID</label><input type="text" id="ghlLoc" class="mono" placeholder="Sub-account location ID" value="${esc(st.ghl.locationId)}" autocomplete="off"></div>
            </div>
            <div class="hint">In GoHighLevel: Settings → Private Integrations → Create, with the <span class="mono">contacts.readonly</span> and <span class="mono">contacts.write</span> scopes. The Location ID is under Settings → Business Profile.</div>
            <div class="row" style="margin-top:16px;justify-content:flex-end">
              ${st.ghl.connected ? '<button type="button" class="btn ghost danger" id="ghlOff">Disconnect</button>' : ''}
              <button class="btn" id="ghlSave">${st.ghl.connected ? 'Update' : 'Verify and connect'}</button>
            </div>
          </form>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>Runtime</h2><p>Server configuration, read only.</p></div></div>
          <div class="card-body"><dl class="kv">
            <dt>Voice model</dt><dd class="mono">${esc(S.me.models.live)}</dd>
            <dt>Delegate model</dt><dd class="mono">${esc(S.me.models.delegate)}</dd>
            <dt>Audio</dt><dd class="mono">audio/pcmu · 8 kHz (Twilio Media Streams)</dd>
            <dt>Public URL</dt><dd class="mono">${esc(S.me.baseUrl)}</dd>
          </dl>
          ${/^https:/.test(S.me.baseUrl) ? '' : '<div class="notice warn" style="margin-top:14px">Twilio can only reach a public https URL. Deploy (e.g. Railway) or use a tunnel, and set PUBLIC_BASE_URL.</div>'}
          </div>
        </div>
      </div>`;
    $$('[data-theme-choice]').forEach((button) => {
      button.onclick = () => {
        const selected = window.VAFTheme.set(button.dataset.themeChoice);
        $$('[data-theme-choice]').forEach((item) => {
          const on = item.dataset.themeChoice === selected;
          item.classList.toggle('on', on);
          item.setAttribute('aria-checked', String(on));
        });
        toast(`${selected[0].toUpperCase() + selected.slice(1)} theme selected`);
      };
    });
    $('#twForm').onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('#twSave');
      btn.disabled = true;
      btn.textContent = 'Verifying…';
      try {
        S.settings = await api('/settings/twilio', { method: 'PUT', body: { accountSid: $('#twSid').value.trim(), authToken: $('#twToken').value.trim() } });
        S.numbers = null;
        toast('Twilio connected');
        renderSettings();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
        btn.textContent = 'Verify and connect';
      }
    };
    $('#twOff') && ($('#twOff').onclick = async () => {
      if (!(await confirmBox({ title: 'Disconnect Twilio?', message: 'Agents stop answering and placing calls until you reconnect.', okLabel: 'Disconnect', danger: true }))) return;
      S.settings = await api('/settings/twilio', { method: 'DELETE' });
      S.numbers = null;
      renderSettings();
    });
    $('#oaForm').onsubmit = async (e) => {
      e.preventDefault();
      const key = $('#oaKey').value.trim();
      if (!key) return toast('Paste a key first', true);
      try {
        S.settings = await api('/settings/openai', { method: 'PUT', body: { apiKey: key } });
        toast('OpenAI key saved');
        renderSettings();
      } catch (err) {
        toast(err.message, true);
      }
    };
    $('#oaOff') && ($('#oaOff').onclick = async () => {
      S.settings = await api('/settings/openai', { method: 'PUT', body: { apiKey: '' } });
      renderSettings();
    });
    $('#ghlForm').onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('#ghlSave');
      btn.disabled = true;
      btn.textContent = 'Verifying…';
      try {
        S.settings = await api('/settings/ghl', { method: 'PUT', body: { token: $('#ghlToken').value.trim(), locationId: $('#ghlLoc').value.trim() } });
        toast('GoHighLevel connected');
        renderSettings();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
        btn.textContent = 'Verify and connect';
      }
    };
    $('#jobberOff') && ($('#jobberOff').onclick = async () => {
      if (!(await confirmBox({ title: 'Disconnect Jobber?', message: 'New bookings stay saved here until Jobber is connected again.', okLabel: 'Disconnect', danger: true }))) return;
      await api('/jobber', { method: 'DELETE' });
      renderSettings();
    });
    $('#ghlOff') && ($('#ghlOff').onclick = async () => {
      if (!(await confirmBox({ title: 'Disconnect GoHighLevel?', message: 'New leads and call results stop syncing until you reconnect.', okLabel: 'Disconnect', danger: true }))) return;
      S.settings = await api('/settings/ghl', { method: 'DELETE' });
      renderSettings();
    });
  }

  // ---------------------------------------------------------------- boot

  (async function boot() {
    S.me = await api('/me');
    const name = S.me.user.name || S.me.user.email;
    $('#who').textContent = S.me.actingAsShop ? (S.me.user.name || S.me.user.email) : S.me.user.email;
    $('#initials').textContent = initials(name);
    if (!location.hash) {
      const agencyHome = S.me.user.role === 'agency_admin' && !S.me.actingAsShop;
      history.replaceState(null, '', '#' + (agencyHome ? 'clients' : 'home'));
    }
    window.VAF.applyShell?.(S.me);
    await loadSettings();
    route();
  })().catch((err) => {
    main.innerHTML = `<div class="page"><div class="notice bad">${esc(err.message)}</div></div>`;
  });
})();
