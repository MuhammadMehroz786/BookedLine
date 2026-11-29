// Forms (builder + follow-up call script + share link) and CRM (form leads, call results, GHL sync).
// Uses the helpers app.js shares on window.VAF.
(function () {
  'use strict';
  const V = window.VAF;
  const { S, $, $$, esc, icon, api, toast, copyText, when, dur, main } = V;

  const FIELD_TYPES = [
    ['text', 'Short text'], ['email', 'Email'], ['phone', 'Phone'], ['textarea', 'Long text'],
    ['select', 'Dropdown'], ['number', 'Number'], ['date', 'Date'], ['checkbox', 'Checkbox'],
  ];
  const CALL_STATUS = {
    off: ['No call', ''], scheduled: ['Queued', 'accent'], dialing: ['Dialing', 'ok live'], calling: ['Calling', 'ok live'],
    completed: ['Answered', 'ok'], no_answer: ['No answer', 'warn'], failed: ['Failed', 'bad'], invalid_phone: ['Bad number', 'bad'],
  };
  const GHL_STATUS = { synced: ['Synced', 'ok'], pending: ['Syncing', 'accent'], error: ['Error', 'bad'], not_connected: ['Not connected', ''], off: ['Off', ''] };
  const pill = (map, k) => {
    const [label, cls] = map[k] || [k || '—', ''];
    return `<span class="pill ${cls}"><span class="d"></span>${esc(label)}</span>`;
  };

  const F = { list: [], agents: [], id: null, draft: null, tab: 'form', test: null, lines: [], fmt: null };

  // ---------------------------------------------------------------- forms page

  async function renderForms(id) {
    const [{ forms }, { agents }] = await Promise.all([api('/forms'), api('/agents')]);
    if (!S.settings) await V.loadSettings();
    F.list = forms;
    F.agents = agents;
    if (!id && forms.length && window.innerWidth > 900) id = forms[0].id;
    F.id = forms.some((f) => f.id === id) ? id : null;
    main.innerHTML = `
      <div class="page-head">
        <div><h1>Forms</h1><p>Share a form, capture leads into your CRM and GoHighLevel, and call each lead automatically.</p></div>
        <button class="btn ${forms.length ? 'primary' : ''}" id="newForm">${icon('plus')} Create form</button>
      </div>
      <div class="workspace">
        <div class="list-col"><div id="formList">${formList()}</div></div>
        <div class="editor-col" id="fEditor"></div>
      </div>`;
    $('#newForm').onclick = createForm;
    $('#formList').onclick = (e) => {
      const b = e.target.closest('[data-id]');
      if (b) V.go('forms/' + b.dataset.id);
    };
    if (F.id) openForm(F.id);
    else
      $('#fEditor').innerHTML = `<div class="blank"><div><div class="ic">${icon('plus')}</div><h2>${forms.length ? 'Select a form' : 'Create your first form'}</h2><p class="muted small" style="margin:6px 0 16px;max-width:360px">Choose the fields, share the link, and every person who fills it in gets a follow-up call from your agent.</p>${forms.length ? '' : `<button class="btn primary" id="blankForm">${icon('plus')} Create form</button>`}</div></div>`;
    $('#blankForm') && ($('#blankForm').onclick = createForm);
  }

  function formList() {
    if (!F.list.length) return '<div class="empty">No forms yet</div>';
    return F.list
      .map((f) => `<button class="agent-row ${f.id === F.id ? 'on' : ''}" data-id="${f.id}">
        <span class="avatar">${icon('copy')}</span>
        <span class="grow"><div class="ell" style="font-weight:500">${esc(f.name)}</div><div class="sub ell">${f.leads} lead${f.leads === 1 ? '' : 's'} · ${f.active ? (f.call.enabled ? 'Calls on' : 'Calls off') : 'Paused'}</div></span>
      </button>`)
      .join('');
  }

  // Ask for the event name in an in-app box, then create and open the form.
  async function createForm() {
    const name = await V.ask({
      title: 'Create form',
      label: 'Event name',
      placeholder: 'e.g. Spring Gala 2027',
      hint: 'The form is named after it. You can change it later.',
      okLabel: 'Create form',
    });
    if (!name) return;
    try {
      const { form } = await api('/forms', { body: { name } });
      F.tab = 'form';
      V.go('forms/' + form.id);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function openForm(id) {
    const { form } = await api('/forms/' + id);
    F.draft = JSON.parse(JSON.stringify(form));
    S.dirty = false;
    F.lines = [];
    drawEditor();
    if (F.focusName) {
      F.focusName = false;
      const el = $('#fBody [data-p="name"]');
      el?.focus();
      el?.select();
    }
  }

  function markDirty() {
    if (S.dirty) return;
    S.dirty = true;
    const b = $('#fSave');
    if (b) {
      b.disabled = false;
      b.classList.add('primary');
      b.textContent = 'Save changes';
    }
  }

  function drawEditor() {
    const f = F.draft;
    $('#fEditor').innerHTML = `
      <div class="editor-head">
        <span class="avatar" style="width:36px;height:36px">${icon('copy')}</span>
        <div class="grow">
          <div class="row" style="gap:8px"><h2 class="ell">${esc(f.name)}</h2>${f.active ? '<span class="pill ok"><span class="d"></span>Accepting</span>' : '<span class="pill"><span class="d"></span>Paused</span>'}<span class="pill">${f.leads || 0} leads</span></div>
          <div class="muted tiny mono" style="margin-top:2px">${esc(f.id)}</div>
        </div>
        <a class="btn ghost sm" href="#crm" title="Open leads in the CRM">View leads</a>
        <button class="btn ghost danger sm" id="fDel" title="Delete form">${icon('trash')}</button>
        <button class="btn ${S.dirty ? 'primary' : ''}" id="fSave" ${S.dirty ? '' : 'disabled'}>${S.dirty ? 'Save changes' : `${icon('check')} Saved`}</button>
      </div>
      <div class="editor-body">
        <div>
          <div class="tabs" id="fTabs">
            <button data-tab="form" class="${F.tab === 'form' ? 'on' : ''}">1 · Form</button>
            <button data-tab="call" class="${F.tab === 'call' ? 'on' : ''}">2 · Follow-up call</button>
          </div>
          <div id="fBody" style="margin-top:16px"></div>
        </div>
        <div class="rail" id="fRail"></div>
      </div>`;
    $('#fTabs').onclick = (e) => {
      const b = e.target.closest('[data-tab]');
      if (!b) return;
      F.tab = b.dataset.tab;
      $$('#fTabs button').forEach((x) => x.classList.toggle('on', x === b));
      drawBody();
      drawRail();
    };
    $('#fSave').onclick = saveForm;
    $('#fDel').onclick = deleteForm;
    drawBody();
    drawRail();
  }

  // ---- data binding: [data-p="call.opening"] writes into F.draft by path

  function setPath(obj, path, value) {
    const keys = path.split('.');
    let o = obj;
    for (const k of keys.slice(0, -1)) o = o[k];
    o[keys[keys.length - 1]] = value;
  }
  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
  }
  const inp = (p, opts = {}) => `<input type="${opts.type || 'text'}" data-p="${p}" value="${esc(getPath(F.draft, p))}" placeholder="${esc(opts.ph || '')}" ${opts.attrs || ''}>`;
  const area = (p, opts = {}) => `<textarea data-p="${p}" rows="${opts.rows || 3}" placeholder="${esc(opts.ph || '')}">${esc(getPath(F.draft, p))}</textarea>`;
  const fld = (label, html, hint) => `<div class="field"><label>${label}</label>${html}${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  const sw = (p, title, desc) => `<div class="toggle"><div><div class="t">${title}</div><div class="d">${desc}</div></div><label class="switch" style="margin:0"><input type="checkbox" data-p="${p}" ${getPath(F.draft, p) ? 'checked' : ''}><span></span></label></div>`;

  function drawBody() {
    const f = F.draft;
    const body = $('#fBody');
    if (F.tab === 'form') {
      body.innerHTML = `
        <div class="card"><div class="card-head"><div><h2>Form page</h2><p>What people see when they open your link.</p></div></div><div class="card-body">
          <div class="grid2">${fld('Internal name', inp('name', { ph: 'Event inquiry' }), 'Only you see this.')}${fld('Submit button', inp('submitLabel', { ph: 'Submit' }))}</div>
          ${fld('Heading', inp('title', { ph: 'Tell us about your event' }))}
          ${fld('Description', area('description', { rows: 2, ph: 'Leave your details and we will call you within minutes.' }))}
          ${fld('Thank-you message', inp('thankYou', { ph: "Thanks! We'll call you in a moment." }))}
          <div class="grid2">${fld('Default country code', inp('defaultCountry', { ph: '+1' }), 'Used when someone types a number without a country code.')}<div></div></div>
        </div><div class="card-body" style="padding-top:0">${sw('active', 'Accepting responses', 'Turn off to pause the form; the link shows "not available".')}</div></div>

        <div class="card"><div class="card-head"><div><h2>Fields</h2><p>What to ask on the form. A Phone field is needed for follow-up calls.</p></div><button class="btn sm" id="addField">${icon('plus')} Add field</button></div>
          <div class="card-body" id="fieldRows">${fieldRows()}</div></div>

        <div class="card"><div class="card-head"><div><h2>GoHighLevel</h2><p>Each lead becomes a contact with tags and a note of their answers.</p></div>${S.settings?.ghl?.connected ? '<span class="pill ok"><span class="d"></span>Connected</span>' : '<a class="pill warn" href="#settings"><span class="d"></span>Connect in Credentials</a>'}</div>
          <div class="card-body" style="padding-top:6px;padding-bottom:6px">${sw('ghl.enabled', 'Send leads to GoHighLevel', 'Create or update the contact when the form is submitted, and add the call results afterwards.')}</div>
          <div class="card-body" style="padding-top:0"><div class="grid2">${fld('Tags on submit', inp('ghl.tags', { ph: 'voice-factory, form-lead' }), 'Comma separated.')}${fld('Tag after an answered call', inp('ghl.callTag', { ph: 'ai-call-completed' }))}</div></div></div>`;
      $('#addField').onclick = () => {
        f.fields.push({ id: '', label: 'New field', type: 'text', required: false, placeholder: '', options: [] });
        markDirty();
        $('#fieldRows').innerHTML = fieldRows();
      };
      $('#fieldRows').onclick = onFieldClick;
      $('#fieldRows').oninput = $('#fieldRows').onchange = onFieldInput;
    } else {
      const agentOpts = F.agents.map((a) => `<option value="${a.id}" ${a.id === f.call.agentId ? 'selected' : ''}>${esc(a.name)}${a.phoneNumber ? ' · ' + esc(a.phoneNumber) : ' · no number'}</option>`).join('');
      body.innerHTML = `
        <div class="card"><div class="card-head"><div><h2>Automatic call</h2><p>Every new lead is called on the number they entered.</p></div></div>
          <div class="card-body" style="padding-top:6px;padding-bottom:6px">${sw('call.enabled', 'Call every new lead', 'Places a call from the agent\'s Twilio number shortly after the form is submitted.')}</div>
          <div class="card-body" style="padding-top:0"><div class="grid2">
            ${fld('Calling agent', `<select data-p="call.agentId"><option value="">Choose an agent…</option>${agentOpts}</select>`, 'Voice, persona, company knowledge and phone number come from this agent.')}
            ${fld('Call after (minutes)', inp('call.delayMinutes', { type: 'number', attrs: 'min="0" max="1440"' }), '0 calls immediately.')}
          </div></div></div>

        <div class="card"><div class="card-head"><div><h2>Call script</h2><p>Use <span class="mono">{{name}}</span>, <span class="mono">{{agent}}</span>, <span class="mono">{{company}}</span>, <span class="mono">{{form}}</span>.</p></div></div><div class="card-body">
          ${fld('1 · Opening line', area('call.opening', { rows: 2 }), 'The first thing the agent says: who it is and that they filled in the form.')}
          ${fld('2 · About the business', area('call.pitch', { rows: 3, ph: 'We are a full-service event planning company in New York. We plan and produce corporate and private events end to end.' }), 'One or two sentences the agent uses to explain who you are. Leave empty to use the agent\'s knowledge base.')}
          <div class="field"><div class="row spread" style="margin-bottom:6px"><label style="margin:0">3 · Questions to ask</label><button class="btn sm" id="addQ">${icon('plus')} Add question</button></div><div id="qRows">${questionRows()}</div><div class="hint">Asked one at a time, in this order. The answers appear in the CRM and in GoHighLevel.</div></div>
          ${fld('4 · Closing', area('call.closing', { rows: 2 }))}
        </div></div>

        <div class="card"><div class="card-head"><div><h2>Consent</h2><p>Shown as a required checkbox on the form when calls are on.</p></div></div><div class="card-body">
          ${fld('Consent text', area('consentText', { rows: 3 }), 'AI phone calls to consumers need their prior consent. Every submission stores this text, the time and the IP address.')}
        </div></div>`;
      $('#addQ').onclick = () => {
        f.call.questions.push({ id: '', question: '' });
        markDirty();
        $('#qRows').innerHTML = questionRows();
        $$('#qRows input').pop()?.focus();
      };
      $('#qRows').onclick = onQuestionClick;
      $('#qRows').oninput = onQuestionInput;
    }
    body.oninput = body.onchange = onPathInput;
  }

  function onPathInput(e) {
    const el = e.target.closest('[data-p]');
    if (!el) return;
    if (el.tagName === 'SELECT' && e.type === 'input') return;
    const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
    setPath(F.draft, el.dataset.p, v);
    markDirty();
    if (el.dataset.p === 'call.agentId' || el.dataset.p === 'call.enabled') drawRail();
  }

  // ---- fields editor

  function fieldRows() {
    const f = F.draft;
    if (!f.fields.length) return '<div class="empty">No fields. Add at least a name and a phone number.</div>';
    return f.fields
      .map(
        (x, i) => `<div class="frow" data-i="${i}">
          <div class="frow-top">
            <div><span class="frow-k">Question / label</span><input type="text" data-fk="label" value="${esc(x.label)}" placeholder="e.g. Event date"></div>
            <div><span class="frow-k">Type</span><select data-fk="type">${FIELD_TYPES.map(([v, l]) => `<option value="${v}" ${v === x.type ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
          </div>
          <div class="frow-bottom">
            ${x.type === 'select'
              ? `<div><span class="frow-k">Options, one per line</span><textarea data-fk="options" rows="2" placeholder="Wedding&#10;Corporate event">${esc((x.options || []).join('\n'))}</textarea></div>`
              : x.type === 'checkbox'
                ? '<div class="muted small">Shown as a tick box.</div>'
                : `<div><span class="frow-k">Placeholder</span><input type="text" data-fk="placeholder" value="${esc(x.placeholder || '')}" placeholder="Optional hint inside the box"></div>`}
            <div class="frow-actions">
              <label class="req-check"><input type="checkbox" data-fk="required" ${x.required ? 'checked' : ''}> Required</label>
              <span class="frow-sep"></span>
              <button class="btn ghost sm" data-act="up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
              <button class="btn ghost sm" data-act="down" title="Move down" ${i === f.fields.length - 1 ? 'disabled' : ''}>↓</button>
              <button class="btn ghost danger sm" data-act="del" title="Remove field">${icon('x')}</button>
            </div>
          </div>
        </div>`,
      )
      .join('');
  }

  function onFieldClick(e) {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const i = Number(b.closest('[data-i]').dataset.i);
    const list = F.draft.fields;
    if (b.dataset.act === 'del') list.splice(i, 1);
    if (b.dataset.act === 'up' && i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]];
    if (b.dataset.act === 'down' && i < list.length - 1) [list[i + 1], list[i]] = [list[i], list[i + 1]];
    markDirty();
    $('#fieldRows').innerHTML = fieldRows();
  }

  function onFieldInput(e) {
    const el = e.target.closest('[data-fk]');
    if (!el) return;
    if (el.tagName === 'SELECT' && e.type === 'input') return;
    e.stopPropagation();
    const field = F.draft.fields[Number(el.closest('[data-i]').dataset.i)];
    const k = el.dataset.fk;
    if (k === 'required') field.required = el.checked;
    else if (k === 'options') field.options = el.value.split('\n').map((s) => s.trim()).filter(Boolean);
    else field[k] = el.value;
    markDirty();
    if (k === 'type') $('#fieldRows').innerHTML = fieldRows();
  }

  // ---- questions editor

  function questionRows() {
    const q = F.draft.call.questions;
    if (!q.length) return '<div class="empty" style="padding:14px">No questions yet</div>';
    return q
      .map(
        (x, i) => `<div class="qrow" data-i="${i}">
          <span class="qnum">${i + 1}</span>
          <input type="text" value="${esc(x.question)}" placeholder="e.g. When is your event, and how many guests?">
          <div class="row nowrap" style="gap:2px">
            <button class="btn ghost sm" data-act="up" ${i === 0 ? 'disabled' : ''}>↑</button>
            <button class="btn ghost sm" data-act="down" ${i === q.length - 1 ? 'disabled' : ''}>↓</button>
            <button class="btn ghost danger sm" data-act="del">${icon('x')}</button>
          </div>
        </div>`,
      )
      .join('');
  }

  function onQuestionClick(e) {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const i = Number(b.closest('[data-i]').dataset.i);
    const list = F.draft.call.questions;
    if (b.dataset.act === 'del') list.splice(i, 1);
    if (b.dataset.act === 'up' && i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]];
    if (b.dataset.act === 'down' && i < list.length - 1) [list[i + 1], list[i]] = [list[i], list[i + 1]];
    markDirty();
    $('#qRows').innerHTML = questionRows();
  }

  function onQuestionInput(e) {
    const el = e.target.closest('.qrow input');
    if (!el) return;
    e.stopPropagation();
    F.draft.call.questions[Number(el.closest('[data-i]').dataset.i)].question = el.value;
    markDirty();
  }

  // ---- rail

  function drawRail() {
    const f = F.draft;
    const probs = f.problems || [];
    const embed = `<iframe src="${f.shareUrl}" style="width:100%;max-width:560px;height:720px;border:0" title="${esc(f.title || f.name)}"></iframe>`;
    const live = !!F.test;
    $('#fRail').innerHTML = `
      <div class="card">
        <div class="card-head"><div><h2>Share</h2><p>Send the link or embed it on your site.</p></div></div>
        <div class="card-body">
          <div class="copy"><input type="text" readonly value="${esc(f.shareUrl)}"><button class="btn" data-copy="${esc(f.shareUrl)}" title="Copy link">${icon('copy')}</button></div>
          <div class="row" style="margin-top:10px"><a class="btn sm" href="${esc(f.shareUrl)}" target="_blank" rel="noopener">${icon('out')} Open form</a><button class="btn sm ghost" data-copy="${esc(embed)}">Copy embed code</button></div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Status</h2>${probs.length ? `<span class="pill warn"><span class="d"></span>${probs.length} to fix</span>` : '<span class="pill ok"><span class="d"></span>Ready</span>'}</div>
        <div class="card-body stack-sm">${probs.length ? probs.map((p) => `<div class="notice warn">${esc(p)}</div>`).join('') : '<p class="muted small">Leads will be saved, synced and called as configured.</p>'}${S.dirty ? '<p class="muted tiny">Save to re-check.</p>' : ''}</div>
      </div>
      ${F.tab === 'call' ? `
      <div class="card">
        <div class="card-head"><div><h2>Test the follow-up call</h2><p>You play the lead. Runs in your browser, no Twilio needed.</p></div><span class="pill ${live ? 'ok live' : ''}"><span class="d"></span>${live ? 'Live' : 'Idle'}</span></div>
        <div class="card-body">
          <div class="talk"><div class="orb ${live ? 'live' : ''}" id="fOrb"><div class="core"></div></div><div class="muted small" id="fStatus">${live ? 'Live' : S.dirty ? 'Save first: tests use the saved script' : 'Uses the saved script and your latest lead\'s answers'}</div></div>
          <button class="btn ${live ? 'end' : 'primary'} block lg" id="fTest" ${f.call.agentId ? '' : 'disabled'}>${live ? 'End call' : `${icon('mic')} Start test call`}</button>
          <div class="transcript" id="fLog" style="margin-top:14px">${linesHtml()}</div>
        </div>
      </div>` : ''}`;
    $$('[data-copy]', $('#fRail')).forEach((b) => (b.onclick = () => copyText(b.dataset.copy)));
    $('#fTest') && ($('#fTest').onclick = toggleTest);
  }

  function linesHtml() {
    const agent = F.agents.find((a) => a.id === F.draft?.call?.agentId);
    const who = (r) => (r === 'agent' ? esc(agent?.agentName || 'Agent') : r === 'tool' ? 'Tool' : 'You');
    return F.lines.map((l) => `<div class="msg ${l.role}"><div class="who">${who(l.role)}</div><div class="t">${esc(l.text)}</div></div>`).join('');
  }

  async function toggleTest() {
    if (F.test) return F.test.hangup();
    if (S.dirty) return toast('Save the form first', true);
    if (!window.isSecureContext) return toast('Microphone access needs https (or localhost)', true);
    const f = F.draft;
    F.lines = [];
    const formId = f.id;
    const ui = () => $('#fLog') && F.draft?.id === formId;
    const draw = () => {
      if (!ui()) return;
      $('#fLog').innerHTML = linesHtml();
      $('#fLog').scrollTop = $('#fLog').scrollHeight;
    };
    try {
      $('#fTest').disabled = true;
      $('#fStatus').textContent = 'Requesting microphone…';
      F.test = await window.startTestCall(
        f.call.agentId,
        {
          onStatus: (t) => ui() && ($('#fStatus').textContent = t),
          onTranscript: (role, text, index) => {
            const line = F.lines.find((l) => l.index === index);
            if (line) line.text = text;
            else F.lines.push({ role, text, index });
            draw();
          },
          onTool: (name, args) => {
            const text = name === 'save_answers' ? 'Saved answers: ' + Object.values(args).filter(Boolean).join(' · ') : name === 'end_call' ? 'Ending the call' : name;
            F.lines.push({ role: 'tool', text });
            draw();
          },
          onLevel: (lv) => ui() && $('#fOrb').style.setProperty('--lv', String(1 + Math.min(lv * 2.2, 0.45))),
          onEnd: (reason) => {
            F.test = null;
            if (ui()) {
              drawRail();
              $('#fStatus').textContent = `Call ended: ${reason}`;
              draw();
            }
          },
        },
        { mode: 'outbound', form: formId },
      );
      drawRail();
      $('#fStatus').textContent = 'Connecting…';
    } catch (err) {
      F.test = null;
      toast(err.name === 'NotAllowedError' ? 'Microphone permission was denied' : err.message, true);
      drawRail();
    }
  }

  async function saveForm() {
    const b = $('#fSave');
    b.disabled = true;
    b.textContent = 'Saving…';
    try {
      const { form } = await api('/forms/' + F.draft.id, { method: 'PUT', body: F.draft });
      form.leads = F.draft.leads;
      F.draft = JSON.parse(JSON.stringify(form));
      S.dirty = false;
      F.list = F.list.map((x) => (x.id === form.id ? form : x));
      $('#formList').innerHTML = formList();
      drawEditor();
      toast('Form saved');
    } catch (err) {
      toast(err.message, true);
      b.disabled = false;
      b.textContent = 'Save changes';
    }
  }

  async function deleteForm() {
    if (!(await V.confirmBox({ title: `Delete ${F.draft.name}?`, message: 'All of its leads are deleted too and the share link stops working. This cannot be undone.', okLabel: 'Delete form', danger: true }))) return;
    try {
      await api('/forms/' + F.draft.id, { method: 'DELETE' });
      S.dirty = false;
      toast('Form deleted');
      V.go('forms');
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ---------------------------------------------------------------- CRM

  const C = { formId: '', status: '' };

  async function renderCrm(openId) {
    const { forms } = await api('/forms');
    main.innerHTML = `
      <div class="page-head">
        <div><h1>CRM</h1><p>Every form lead, their answers, the follow-up call and the GoHighLevel sync.</p></div>
        <div class="row">
          <select id="crmForm" style="width:200px"><option value="">All forms</option>${forms.map((f) => `<option value="${f.id}" ${f.id === C.formId ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select>
          <select id="crmStatus" style="width:160px"><option value="">Any call status</option>${Object.entries(CALL_STATUS).map(([k, [l]]) => `<option value="${k}" ${k === C.status ? 'selected' : ''}>${l}</option>`).join('')}</select>
        </div>
      </div>
      <div class="page"><div id="crmStats"></div><div class="card"><div id="crmTable"><div class="empty">Loading…</div></div></div></div>`;
    const load = async () => {
      if (!$('#crmTable')) return;
      const { leads } = await api('/leads' + (C.formId ? '?formId=' + encodeURIComponent(C.formId) : ''));
      drawLeads(leads);
    };
    $('#crmForm').onchange = (e) => {
      C.formId = e.target.value;
      load();
    };
    $('#crmStatus').onchange = (e) => {
      C.status = e.target.value;
      load();
    };
    await load();
    S.pollTimer = setInterval(load, 6000);
    if (openId) openLead(openId);
  }

  function drawLeads(all) {
    const leads = C.status ? all.filter((l) => l.callStatus === C.status) : all;
    const called = all.filter((l) => ['completed', 'no_answer', 'failed'].includes(l.callStatus)).length;
    const answered = all.filter((l) => l.callStatus === 'completed').length;
    const pending = all.filter((l) => ['scheduled', 'dialing', 'calling'].includes(l.callStatus)).length;
    $('#crmStats').innerHTML = `<div class="stats">
      <div class="card stat"><div class="muted small">Leads</div><div class="n">${all.length}</div></div>
      <div class="card stat"><div class="muted small">Calls placed</div><div class="n">${called}</div></div>
      <div class="card stat"><div class="muted small">Answered</div><div class="n">${answered}${called ? `<span class="muted small" style="font-weight:400"> · ${Math.round((answered / called) * 100)}%</span>` : ''}</div></div>
      <div class="card stat"><div class="muted small">In queue</div><div class="n" style="${pending ? 'color:var(--accent)' : ''}">${pending}</div></div>
    </div>`;
    if (!leads.length) {
      $('#crmTable').innerHTML = `<div class="blank"><div><div class="ic">${icon('copy')}</div><h2>${all.length ? 'No leads match' : 'No leads yet'}</h2><p class="muted small" style="margin-top:6px">${all.length ? 'Try another filter.' : 'Share a form link from the Forms page; submissions show up here.'}</p></div></div>`;
      return;
    }
    $('#crmTable').innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>Submitted</th><th>Name</th><th>Phone</th><th>Form</th><th>Call</th><th>GoHighLevel</th><th>Summary</th></tr></thead>
      <tbody>${leads
        .map(
          (l) => `<tr data-lead="${l.id}">
            <td>${when(l.created_at)}</td>
            <td>${esc(l.contact.name || '—')}</td>
            <td class="mono">${esc(l.contact.phone || '—')}</td>
            <td class="muted">${esc(l.formName || '')}</td>
            <td>${pill(CALL_STATUS, l.callStatus)}</td>
            <td>${pill(GHL_STATUS, l.ghl.status || 'off')}</td>
            <td class="wrap ell" style="max-width:320px">${esc(l.callSummary || l.callError || '')}</td>
          </tr>`,
        )
        .join('')}</tbody></table></div>`;
    $('#crmTable').onclick = (e) => {
      const r = e.target.closest('[data-lead]');
      if (r) openLead(r.dataset.lead);
    };
  }

  async function openLead(id) {
    $('.drawer-bg')?.remove();
    $('.drawer')?.remove();
    const bg = document.createElement('div');
    bg.className = 'drawer-bg';
    const dr = document.createElement('div');
    dr.className = 'drawer';
    dr.innerHTML = '<div class="empty">Loading…</div>';
    document.body.append(bg, dr);
    let timer;
    const close = () => {
      bg.remove();
      dr.remove();
      clearInterval(timer);
    };
    bg.onclick = close;
    const draw = async () => {
      const { lead: l } = await api('/leads/' + id);
      const active = ['scheduled', 'dialing', 'calling'].includes(l.callStatus);
      dr.innerHTML = `
        <div class="card-head">
          <div><h2>${esc(l.contact.name || 'Lead')}</h2><p>${esc(l.formName || '')} · ${when(l.created_at)}</p></div>
          <div class="row">
            <button class="btn sm ${active ? '' : 'primary'}" id="lCall" ${active || !l.contact.phone ? 'disabled' : ''}>${icon('phone')} ${l.callAttempts ? 'Call again' : 'Call now'}</button>
            <button class="btn ghost sm" id="lClose">${icon('x')}</button>
          </div>
        </div>
        <div class="card-body stack">
          <dl class="kv">
            <dt>Phone</dt><dd class="mono">${esc(l.contact.phone || '—')}</dd>
            <dt>Email</dt><dd>${esc(l.contact.email || '—')}</dd>
            <dt>Call</dt><dd>${pill(CALL_STATUS, l.callStatus)}${l.callStatus === 'scheduled' && l.callAt ? ` <span class="muted small">at ${when(l.callAt)}</span>` : ''}${l.callAttempts ? ` <span class="muted small">· ${l.callAttempts} attempt${l.callAttempts === 1 ? '' : 's'}</span>` : ''}</dd>
            ${l.callDurationSec ? `<dt>Duration</dt><dd>${dur(l.callDurationSec)}</dd>` : ''}
            <dt>GoHighLevel</dt><dd>${pill(GHL_STATUS, l.ghl.status || 'off')} ${l.ghl.contactId ? `<span class="mono small muted">${esc(l.ghl.contactId)}</span>` : ''} <button class="btn ghost sm" id="lGhl">Resync</button></dd>
            ${l.consent ? `<dt>Consent</dt><dd class="small">Agreed ${when(l.consent.at)} from ${esc(l.consent.ip || '?')}</dd>` : ''}
          </dl>
          ${l.callError ? `<div class="notice bad">${esc(l.callError)}</div>` : ''}
          ${l.ghl.error ? `<div class="notice bad">GoHighLevel: ${esc(l.ghl.error)}</div>` : ''}
          ${l.callSummary ? `<div class="card card-pad stack-sm"><div class="row spread"><h3>Call summary</h3>${l.callId ? `<a class="small" href="#calls/${l.callId}">Transcript</a>` : ''}</div><p class="ink2">${esc(l.callSummary)}</p></div>` : ''}
          ${l.callAnswers?.length ? `<div><h3 style="margin-bottom:8px">Answers on the call</h3><dl class="kv qa">${l.callAnswers.map((a) => `<dt>${esc(a.question)}</dt><dd>${a.answer ? esc(a.answer) : '<span class="muted">Not answered</span>'}</dd>`).join('')}</dl></div>` : ''}
          <div><h3 style="margin-bottom:8px">Form answers</h3><dl class="kv qa">${l.answers.map((a) => `<dt>${esc(a.label)}</dt><dd>${esc(a.value === true ? 'Yes' : a.value)}</dd>`).join('') || '<dd class="muted">None</dd>'}</dl></div>
        </div>`;
      $('#lClose', dr).onclick = close;
      $('#lCall', dr).onclick = async () => {
        try {
          await api(`/leads/${id}/call`, { body: {} });
          toast('Call queued. It starts within a few seconds.');
          draw();
        } catch (err) {
          toast(err.message, true);
        }
      };
      $('#lGhl', dr).onclick = async () => {
        try {
          await api(`/leads/${id}/ghl`, { body: {} });
          toast('Synced to GoHighLevel');
          draw();
        } catch (err) {
          toast(err.message, true);
        }
      };
      if (!active) clearInterval(timer);
    };
    await draw().catch((e) => (dr.innerHTML = `<div class="card-body"><div class="notice bad">${esc(e.message)}</div></div>`));
    timer = setInterval(() => (dr.isConnected ? draw().catch(() => {}) : clearInterval(timer)), 4000);
  }

  V.views.forms = renderForms;
  V.views.crm = renderCrm;
})();
