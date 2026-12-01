// BookedLine screens: today, setup wizard, texts, and the agency console.
(function () {
  'use strict';
  const V = window.VAF;
  const { S, $, esc, api, toast, main, when } = V;

  const STEP_LABELS = [
    ['business', 'Business'],
    ['hours', 'Hours'],
    ['services', 'Services'],
    ['emergency', 'Emergency cell'],
    ['language', 'Language'],
    ['jobber', 'Jobber'],
    ['number', 'Phone number'],
  ];

  function applyShell(me) {
    const brand = me.brand || {};
    const agencyConsole = me.user.role === 'agency_admin' && !me.actingAsShop;
    document.body.dataset.role = agencyConsole ? 'agency' : 'shop';
    if (brand.primary) {
      document.documentElement.style.setProperty('--accent', brand.primary);
      document.documentElement.style.setProperty('--accent-hover', brand.primary);
    }
    if (brand.accent) document.documentElement.style.setProperty('--brand-2', brand.accent);
    document.querySelectorAll('[data-brand-name]').forEach((el) => { el.textContent = brand.name || 'BookedLine'; });
    document.querySelectorAll('[data-platform]').forEach((el) => { el.hidden = !!brand.hidePlatform; });
    document.querySelectorAll('[data-brand-logo]').forEach((img) => {
      if (brand.logoUrl) {
        img.hidden = false;
        img.src = brand.logoUrl;
      } else if (brand.hidePlatform) img.hidden = true;
    });
    document.title = brand.hidePlatform ? (brand.name || 'Home') : 'BookedLine';
    mountSwitcher(me);
    let banner = document.getElementById('shopBanner');
    if (me.actingAsShop) {
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'shopBanner';
        banner.className = 'shop-banner';
        const first = document.querySelector('#sidebar .nav-label');
        first.parentNode.insertBefore(banner, first);
      }
      banner.hidden = false;
      banner.innerHTML = `<span>Viewing <b>${esc(me.user.name || me.user.email)}</b></span><button class="btn sm" id="leaveShop" type="button">All clients</button>`;
      $('#leaveShop').onclick = async () => {
        await api('/agency/shops/close', { method: 'POST' });
        location.href = '/app#clients';
        location.reload();
      };
    } else if (banner) banner.hidden = true;
  }
  V.applyShell = applyShell;

  function weekChart(calls) {
  const days = [...Array(7)].map((_, i) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (6 - i));
    return d;
  });
  const counts = days.map((d) => calls.filter((c) => new Date(c.created_at).toDateString() === d.toDateString()).length);
  const max = Math.max(1, ...counts);
  const w = 320;
  const h = 96;
  const gap = 10;
  const bw = (w - gap * 6) / 7;
  const labels = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const bars = counts.map((n, i) => {
    const bh = n ? Math.max(8, (n / max) * (h - 18)) : 8;
    const x = i * (bw + gap);
    const y = h - 16 - bh;
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="4" style="fill:${n ? 'currentColor' : 'var(--line-2)'}"></rect><text x="${(x + bw / 2).toFixed(1)}" y="${h - 2}" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.55">${labels[days[i].getDay()]}</text>`;
  }).join('');
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Calls in the last 7 days" style="color:var(--accent)">${bars}</svg>`;
}

async function mountSwitcher(me) {
  const agencySession = me.user.role === 'agency_admin' || me.actor?.role === 'agency_admin';
  if (!agencySession) return;
  let box = document.getElementById('clientSwitchWrap');
  if (!box) {
    box = document.createElement('div');
    box.id = 'clientSwitchWrap';
    box.className = 'client-switch';
    document.querySelector('#sidebar .sidebar-top')?.after(box);
  }
  try {
    const { shops } = await api('/agency/shops');
    const current = me.actingAsShop ? me.user.id : '';
    box.innerHTML = `<label for="clientSwitch">Client</label><select id="clientSwitch" aria-label="Switch client"><option value="">All clients</option>${shops.map((s) => `<option value="${esc(s.id)}"${s.id === current ? ' selected' : ''}>${esc(s.name || s.email)}</option>`).join('')}</select>`;
    $('#clientSwitch').onchange = async (e) => {
      const id = e.target.value;
      if (!id) await api('/agency/shops/close', { method: 'POST' });
      else await api('/agency/shops/' + id + '/open', { method: 'POST' });
      location.href = '/app#' + (id ? 'home' : 'clients');
      location.reload();
    };
  } catch {
    box.remove();
  }
}

async function renderHome() {
    const me = S.me;
    if (me.user.role === 'agency_admin' && !me.actingAsShop) return V.go('clients');
    const [calls, bookings, ob, messages, agentsRes, jobberRes] = await Promise.all([
      api('/calls'),
      api('/bookings'),
      api('/onboarding'),
      api('/messages'),
      api('/agents').catch(() => ({ agents: [] })),
      api('/jobber').catch(() => ({})),
    ]);
    const list = calls.calls || [];
    const jobs = bookings.bookings || [];
    const agents = agentsRes.agents || [];
    const booked = jobs.filter((b) => b.status === 'pending' || b.status === 'confirmed').length;
    const confirmed = jobs.filter((b) => b.status === 'confirmed').length;
    const emergencies = list.filter((c) => c.emergency).length;
    const texts = messages.messages || [];
    const missed = texts.filter((m) => m.kind === 'missed_call').length;
    const setup = ob.onboarding || {};
    const shop = setup.businessName || me.user.name || 'your shop';
    const lineAgent = agents.find((a) => a.phoneNumber);
    const today = list.filter((c) => new Date(c.startedAt || c.created_at).toDateString() === new Date().toDateString()).length;

    // Setup checklist, modeled on the numbered strip on voice-factory's agents page.
    const steps = [
      { done: !!(setup.businessName && setup.emergencyCell), t: 'Shop details', d: setup.emergencyCell ? 'Hours, services and emergency cell saved' : 'Add the cell that rings for emergencies', href: '#setup' },
      { done: agents.some((a) => a.tested), t: 'Test the receptionist', d: 'Talk to it in your browser first', href: '#agents' },
      { done: !!jobberRes.connected, t: 'Connect Jobber', d: jobberRes.connected ? (jobberRes.accountName || 'Connected') : (setup.jobberSkipped ? 'Skipped for now. Bookings stay here.' : 'So bookings land in Jobber'), href: '#settings' },
      { done: !!lineAgent, t: 'Attach a phone number', d: lineAgent ? 'Your line is answered' : 'Forward your line or attach a Twilio number', href: '#agents' },
    ];
    const left = steps.filter((x) => !x.done).length;
    const hoursLine = (String(setup.hours || '').split(/\n|\. /)[0] || 'Not set').replace(/\.$/, '');
    const lang = { en: 'English', es: 'Spanish', both: 'English and Spanish' }[setup.languages] || 'English and Spanish';
    const pill = (kind, text) => `<span class="pill${kind ? ' ' + kind : ''}"><span class="d"></span>${esc(text)}</span>`;
    const outcome = (c) => c.emergency ? pill('bad', 'Emergency') : c.transferredTo ? pill('warn', 'Transferred') : pill('', c.status || 'Ended');
    const phoneIcon = '<svg class="i" viewBox="0 0 24 24"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2Z"/></svg>';
    const micIcon = '<svg class="i" viewBox="0 0 24 24"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 11a7 7 0 0 1-14 0M12 18v3"/></svg>';

    const callsCard = list.length
      ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>From</th><th>What happened</th><th>Outcome</th></tr></thead><tbody>
          ${list.slice(0, 8).map((c) => `<tr data-href="#calls/${c.id}"><td>${esc(when(c.startedAt || c.created_at))}</td><td class="mono">${esc(c.from || 'Browser test')}</td><td class="wrap">${esc(c.summary || 'In progress')}</td><td>${outcome(c)}</td></tr>`).join('')}
        </tbody></table></div>`
      : `<div class="blank"><div><div class="ic">${phoneIcon}</div><h3>No calls yet</h3><p class="muted small" style="margin-top:4px">Run a test call, or attach your number and calls show up here.</p><a class="btn primary" style="margin-top:14px" href="#agents">Start a test call</a></div></div>`;

    main.innerHTML = `
      <div class="page-head">
        <div><h1>Today</h1><p>${esc(shop)} · ${esc(new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }))}</p></div>
        <div class="row">
          ${lineAgent ? pill('ok live', 'Line live') : pill('warn', 'Not live yet')}
          <a class="btn" href="#agents">${micIcon}Test call</a>
          ${left ? '<a class="btn primary" href="#setup">Finish setup</a>' : '<a class="btn primary" href="#calls">Open calls</a>'}
        </div>
      </div>
      ${left ? `<div class="card setup-card"><div class="setup">${steps.map((x, i) => `
        <a class="s${x.done ? ' done' : ''}" href="${x.href}">
          <div class="row nowrap"><span class="num">${x.done ? '&#10003;' : i + 1}</span><h3>${esc(x.t)}</h3></div>
          <p class="muted tiny">${esc(x.d)}</p>
        </a>`).join('')}</div></div>` : ''}
      <div class="page">
        <div class="stats">
          <div class="card stat"><div class="muted small">Calls answered</div><div class="n">${list.length}</div><div class="tiny muted">${today} today</div></div>
          <div class="card stat"><div class="muted small">Jobs booked</div><div class="n">${booked}</div><div class="tiny muted">${confirmed} confirmed by YES</div></div>
          <div class="card stat"><div class="muted small">Emergencies</div><div class="n">${emergencies}</div><div class="tiny muted">Transferred to your cell</div></div>
          <div class="card stat"><div class="muted small">Missed-call texts</div><div class="n">${missed}</div><div class="tiny muted">${texts.length} texts in total</div></div>
        </div>
        <div class="dash-grid">
          <div class="card">
            <div class="card-head"><div><h2>Recent calls</h2><p>Open a row for the transcript and summary.</p></div><a class="btn sm" href="#calls">All calls</a></div>
            ${callsCard}
          </div>
          <div class="dash-rail">
            <div class="card">
              <div class="card-head"><div><h2>Receptionist</h2><p>What callers get right now.</p></div><a class="btn sm ghost" href="#setup">Edit</a></div>
              <div class="card-body"><dl class="kv">
                <dt>Shop</dt><dd>${esc(shop)} · ${setup.trade === 'hvac' ? 'HVAC' : 'Plumbing'}</dd>
                <dt>Hours</dt><dd>${esc(hoursLine)}</dd>
                <dt>Emergencies</dt><dd>${setup.emergencyCell ? `<span class="mono">${esc(setup.emergencyCell)}</span>` : pill('warn', 'No cell set')}</dd>
                <dt>Languages</dt><dd>${esc(lang)}</dd>
                <dt>Jobber</dt><dd>${jobberRes.connected ? pill('ok', 'Connected') : pill('', 'Not connected')}</dd>
                <dt>Phone line</dt><dd>${lineAgent ? `<span class="mono">${esc(lineAgent.phoneNumber)}</span>` : pill('', 'No number yet')}</dd>
              </dl></div>
            </div>
            <div class="card">
              <div class="card-head"><div><h2>Last 7 days</h2><p>Calls by day.</p></div></div>
              <div class="card-body">${weekChart(list)}</div>
            </div>
          </div>
        </div>
      </div>`;
    main.querySelectorAll('[data-href]').forEach((row) => { row.onclick = () => { location.hash = row.dataset.href.slice(1); }; });
  }

  async function renderSetup() {
    const { onboarding: ob, serviceChoices } = await api('/onboarding');
    const state = { ...ob };
    let step = STEP_LABELS.some(([id]) => id === state.step) ? state.step : 'business';
    const draw = () => {
      const idx = Math.max(0, STEP_LABELS.findIndex(([id]) => id === step));
      main.innerHTML = `
        <div class="page-head"><div><h1>Set up the receptionist</h1><p>Step ${idx + 1} of ${STEP_LABELS.length}. You can change any answer later.</p></div></div>
        <div class="page wizard">
          <div class="wiz">
            <nav class="card wiz-steps" aria-label="Setup steps">
              <div class="wiz-progress" role="progressbar" aria-valuemin="1" aria-valuemax="${STEP_LABELS.length}" aria-valuenow="${idx + 1}" aria-label="Setup progress"><span style="width:${Math.round(((idx + 1) / STEP_LABELS.length) * 100)}%"></span></div>
              ${STEP_LABELS.map(([id, label], i) => `<button type="button" class="wiz-step${i < idx ? ' done' : ''}${id === step ? ' on' : ''}" data-step="${id}" aria-current="${id === step ? 'step' : 'false'}"><span class="num">${i < idx ? '&#10003;' : i + 1}</span>${label}</button>`).join('')}
            </nav>
            <form class="card" id="stepForm">
              <div class="card-head"><div><h2>${STEP_LABELS[idx][1]}</h2><p>Step ${idx + 1} of ${STEP_LABELS.length}</p></div></div>
              <div class="card-body">${stepBody(step, state, serviceChoices)}
                <div id="stepErr" class="notice bad hidden" role="alert"></div>
              </div>
              <div class="wiz-foot">
                ${idx > 0 ? '<button class="btn" type="button" id="back">Back</button>' : '<span></span>'}
                <button class="btn primary" type="submit" id="next">${idx === STEP_LABELS.length - 1 ? 'Finish' : 'Save and continue'}</button>
              </div>
            </form>
          </div>
        </div>`;
      main.querySelectorAll('[data-step]').forEach((b) => { b.onclick = () => { read(step, state); step = b.dataset.step; draw(); }; });
      $('#back') && ($('#back').onclick = () => { read(step, state); step = STEP_LABELS[idx - 1][0]; draw(); });
      const trade = () => {
        main.querySelectorAll('[data-trade]').forEach((b) => {
          b.classList.toggle('on', b.dataset.trade === state.trade);
          b.onclick = () => { state.trade = b.dataset.trade; state.services = (serviceChoices[state.trade] || []).slice(); trade(); const box = $('#services'); if (box) box.value = state.services.join('\n'); };
        });
      };
      trade();
      main.querySelectorAll('[data-lang]').forEach((b) => {
        b.classList.toggle('on', b.dataset.lang === state.languages);
        b.onclick = () => { state.languages = b.dataset.lang; main.querySelectorAll('[data-lang]').forEach((x) => x.classList.toggle('on', x.dataset.lang === state.languages)); };
      });
      $('#stepForm').onsubmit = async (e) => {
        e.preventDefault();
        read(step, state);
        $('#stepErr').classList.add('hidden');
        try {
          if (step === 'number') state.numberSkipped = true;
          if (step === 'jobber') state.jobberSkipped = true;
          await api('/onboarding', { method: 'PUT', body: state });
          if (idx === STEP_LABELS.length - 1) {
            await api('/onboarding/finish', { method: 'POST', body: state });
            toast('Your receptionist is ready');
            location.hash = 'home';
            return;
          }
          step = STEP_LABELS[idx + 1][0];
          state.step = step;
          draw();
        } catch (err) {
          $('#stepErr').textContent = err.message;
          $('#stepErr').classList.remove('hidden');
        }
      };
    };
    draw();
  }

  function read(step, state) {
    if (step === 'business') {
      state.businessName = $('#bizName')?.value.trim() || '';
      state.city = $('#bizCity')?.value.trim() || '';
      state.phone = $('#bizPhone')?.value.trim() || '';
    } else if (step === 'hours') state.hours = $('#hours')?.value.trim() || state.hours;
    else if (step === 'services') state.services = ($('#services')?.value || '').split('\n').map((s) => s.trim()).filter(Boolean);
    else if (step === 'emergency') state.emergencyCell = $('#cell')?.value.trim() || '';
  }

  function stepBody(step, state, choices) {
    if (step === 'business') return `
      <h2>What should we call the business?</h2>
      <p class="muted" style="margin:6px 0 16px">Use the name customers already know.</p>
      <div class="field"><label for="bizName">Business name</label><input id="bizName" value="${esc(state.businessName || '')}" required autocomplete="organization"></div>
      <div class="grid2" style="margin-top:14px">
        <div class="field"><label for="bizCity">City or service area</label><input id="bizCity" value="${esc(state.city || '')}" placeholder="Austin"></div>
        <div class="field"><label for="bizPhone">Shop phone, if you have one</label><input id="bizPhone" value="${esc(state.phone || '')}" placeholder="(512) 555-0100"></div>
      </div>
      <p style="margin:16px 0 8px;font-weight:700">What kind of shop?</p>
      <div class="choice-cards">
        <button type="button" data-trade="plumbing" class="${state.trade === 'hvac' ? '' : 'on'}"><strong>Plumbing</strong><span class="muted small">Drains, leaks, water heaters</span></button>
        <button type="button" data-trade="hvac" class="${state.trade === 'hvac' ? 'on' : ''}"><strong>HVAC</strong><span class="muted small">Heat, cooling, furnaces</span></button>
      </div>`;
    if (step === 'hours') return `
      <h2>When are you normally open?</h2>
      <p class="muted" style="margin:6px 0 16px">Emergencies are still transferred at night and on weekends. This schedule is only for ordinary visits.</p>
      <label for="hours">Hours</label>
      <textarea id="hours" class="hours" rows="4">${esc(state.hours || '')}</textarea>`;
    if (step === 'services') return `
      <h2>What do you want the receptionist to book?</h2>
      <p class="muted" style="margin:6px 0 16px">One service per line. We started with common ${state.trade === 'hvac' ? 'HVAC' : 'plumbing'} work.</p>
      <label for="services">Services</label>
      <textarea id="services" rows="7">${esc((state.services || choices[state.trade] || []).join('\n'))}</textarea>`;
    if (step === 'emergency') return `
      <h2>Which cell phone should ring for an emergency?</h2>
      <p class="muted" style="margin:6px 0 16px">No heat and burst pipes are transferred here any time, day or night. Use the full number, like +15125550123.</p>
      <div class="field"><label for="cell">Owner’s cell</label><input id="cell" inputmode="tel" autocomplete="tel" placeholder="+15125550123" value="${esc(state.emergencyCell || '')}" required></div>`;
    if (step === 'language') return `
      <h2>What languages should we answer in?</h2>
      <p class="muted" style="margin:6px 0 16px">If you pick both, the receptionist starts in English and switches to Spanish as soon as the caller does.</p>
      <div class="choice-cards">
        <button type="button" data-lang="en" class="${state.languages === 'en' ? 'on' : ''}"><strong>English</strong></button>
        <button type="button" data-lang="es" class="${state.languages === 'es' ? 'on' : ''}"><strong>Spanish</strong></button>
        <button type="button" data-lang="both" class="${state.languages === 'both' || !state.languages ? 'on' : ''}"><strong>English and Spanish</strong><span class="muted small">Recommended</span></button>
      </div>`;
    if (step === 'jobber') return `
      <h2>Connect Jobber</h2>
      <p class="muted" style="margin:6px 0 16px">Routine visits are created in Jobber for the time window the caller asked for. You can skip this and connect it later in Settings.</p>
      <a class="btn" href="/api/jobber/connect">Connect Jobber</a>
      <p class="hint">If Jobber is not configured on this server yet, skip ahead. Bookings are still saved.</p>`;
    return `
      <h2>The number customers call</h2>
      <p class="muted" style="margin:6px 0 16px">Attach a Twilio number in Settings when you are ready. If your agency provides the phone account, you may already have one. You can finish without it and test in the browser.</p>
      <a class="btn" href="#settings">Open phone settings</a>`;
  }

  async function renderMessages() {
    const { messages } = await api('/messages');
    const label = { missed_call: 'Missed-call text', job_summary: 'Job summary', confirm: 'Confirmation', inbound: 'Reply' };
    main.innerHTML = `
      <div class="page-head"><div><h1>Texts</h1><p>Missed-call texts, job summaries to the owner, and YES replies.</p></div></div>
      <div class="page"><div class="card">${messages.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>Kind</th><th>To</th><th>Message</th><th>Status</th></tr></thead><tbody>
        ${messages.map((m) => `<tr><td>${esc(when(m.at || m.created_at))}</td><td>${esc(label[m.kind] || m.kind || '')}</td><td>${esc(m.to || m.from || '')}</td><td class="wrap">${esc(m.body || '')}</td><td>${esc(m.status || '')}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">No texts yet.</div>'}</div></div>`;
  }

  async function renderClients() {
    const { shops } = await api('/agency/shops');
    main.innerHTML = `
      <div class="page-head"><div><h1>Clients</h1><p>Each shop has its own receptionist, calls and bookings. They see your brand, not BookedLine.</p></div></div>
      <div class="page">
        <form class="card card-pad" id="newShop" style="margin-bottom:16px">
          <h2>Add a shop</h2>
          <div class="grid2" style="margin-top:14px">
            <div class="field"><label for="shopName">Shop name</label><input id="shopName" required placeholder="Pine Plumbing"></div>
            <div class="field"><label for="shopEmail">Login email</label><input id="shopEmail" type="email" required placeholder="owner@pine.example"></div>
            <div class="field"><label for="shopPass">Temporary password</label><input id="shopPass" type="text" required minlength="8" placeholder="At least 8 characters" autocomplete="off"></div>
            <div class="field"><label for="shopTrade">Trade</label><select id="shopTrade"><option value="plumbing">Plumbing</option><option value="hvac">HVAC</option></select></div>
          </div>
          <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="btn primary" type="submit">Create shop</button></div>
        </form>
        <div class="card">${shops.length ? `<div class="table-wrap"><table><thead><tr><th>Shop</th><th>Trade</th><th>Calls</th><th>Setup</th><th></th></tr></thead><tbody>
          ${shops.map((s) => `<tr><td>${esc(s.name)}<div class="muted tiny">${esc(s.email)}</div></td><td>${esc(s.trade || '')}</td><td>${s.calls}</td><td>${s.onboardingComplete ? 'Ready' : 'Needs setup'}</td><td><button class="btn sm" data-open="${s.id}" type="button">Open</button></td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No client shops yet.</div>'}</div>
      </div>`;
    $('#newShop').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/agency/shops', { method: 'POST', body: { name: $('#shopName').value.trim(), email: $('#shopEmail').value.trim(), password: $('#shopPass').value, trade: $('#shopTrade').value } });
        toast('Shop created. Share the email and password with the owner.');
        renderClients();
      } catch (err) { toast(err.message, true); }
    };
    main.querySelectorAll('[data-open]').forEach((b) => {
      b.onclick = async () => {
        await api('/agency/shops/' + b.dataset.open + '/open', { method: 'POST' });
        location.href = '/app#home';
        location.reload();
      };
    });
  }

  async function renderBrand() {
    const { brand } = await api('/agency/brand');
    const drawPreview = () => {
      const name = $('#brandName').value.trim() || 'Your agency';
      const primary = $('#brandPrimary').value || '#dc790a';
      const logo = $('#brandLogo').value.trim();
      $('#previewName').textContent = name;
      $('#previewHead').style.background = primary;
      $('#previewHead').style.color = '#fff';
      const mark = $('#previewLogo');
      if (logo) { mark.hidden = false; mark.src = logo; }
      else mark.hidden = true;
      $('#previewBtn').style.background = primary;
    };
    main.innerHTML = `
      <div class="page-head"><div><h1>Your brand</h1><p>Clients see this name, logo and color on their dashboard, login page, forms and texts. They do not see BookedLine.</p></div></div>
      <div class="page brand-layout">
        <form class="card card-pad" id="brandForm">
          <div class="field"><label for="brandName">Brand name</label><input id="brandName" required value="${esc(brand.name || '')}"></div>
          <div class="field"><label for="brandLogo">Logo link (https)</label><input id="brandLogo" type="url" placeholder="https://" value="${esc(brand.logoUrl || '')}"></div>
          <div class="grid2">
            <div class="field"><label for="brandPrimary">Main color</label><input id="brandPrimary" type="color" value="${esc(brand.primary || '#dc790a')}"></div>
            <div class="field"><label for="brandAccent">Second color</label><input id="brandAccent" type="color" value="${esc(brand.accent || '#ff8a5c')}"></div>
          </div>
          <div class="field"><label for="brandDomain">Custom domain</label><input id="brandDomain" placeholder="calls.youragency.com" value="${esc(brand.domain || '')}"><p class="hint">Point this hostname at this server. Clients who visit it see your login page.</p></div>
          <div id="brandErr" class="notice bad hidden" role="alert"></div>
          <div class="row" style="justify-content:flex-end;margin-top:8px"><button class="btn primary" type="submit">Save brand</button></div>
        </form>
        <aside class="client-preview" aria-label="Client view preview">
          <header id="previewHead"><img id="previewLogo" alt="" width="28" height="28" style="border-radius:8px;background:#fff"> <span id="previewName"></span></header>
          <div class="fake">
            <h3>Good to see you</h3>
            <p class="muted small" style="margin-top:6px">Your calls and bookings.</p>
            <p style="margin-top:14px"><span class="btn sm" id="previewBtn" style="color:#fff">Open today’s calls</span></p>
          </div>
          <p class="tiny" style="padding:0 16px 16px;color:#5c6b66">This preview is what a client sees. The BookedLine name is not on it.</p>
        </aside>
      </div>`;
    ['brandName', 'brandLogo', 'brandPrimary'].forEach((id) => document.getElementById(id)?.addEventListener('input', drawPreview));
    drawPreview();
    $('#brandForm').onsubmit = async (e) => {
      e.preventDefault();
      $('#brandErr').classList.add('hidden');
      try {
        await api('/agency/brand', { method: 'PUT', body: {
          name: $('#brandName').value.trim(),
          logoUrl: $('#brandLogo').value.trim(),
          primary: $('#brandPrimary').value,
          accent: $('#brandAccent').value,
          domain: $('#brandDomain').value.trim(),
        } });
        toast('Brand saved');
      } catch (err) {
        $('#brandErr').textContent = err.message;
        $('#brandErr').classList.remove('hidden');
      }
    };
  }

  async function renderBilling() {
    const bill = await api('/billing');
    main.innerHTML = `
      <div class="page-head"><div><h1>Billing</h1><p>Per-client billing is not connected yet.</p></div></div>
      <div class="page">
        <div class="notice warn" style="margin-bottom:16px">${esc(bill.message)}</div>
        <div class="card"><div class="table-wrap"><table><thead><tr><th>Client</th><th>Plan</th><th>Calls</th><th>Status</th></tr></thead><tbody>
          ${(bill.clients || []).map((c) => `<tr><td>${esc(c.name)}<div class="muted tiny">${esc(c.email || '')}</div></td><td>${esc(c.plan)}</td><td>${c.calls}</td><td>Placeholder</td></tr>`).join('') || '<tr><td colspan="4">No clients yet.</td></tr>'}
        </tbody></table></div></div>
      </div>`;
  }

  V.views.home = renderHome;
  V.views.setup = renderSetup;
  V.views.messages = renderMessages;
  V.views.clients = renderClients;
  V.views.brand = renderBrand;
  V.views.billing = renderBilling;
})();
