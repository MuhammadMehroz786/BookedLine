// BookedLine marketing site: phone demo, calculator, white-label preview, reveal-on-scroll.
(function () {
  'use strict';
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var $ = function (id) { return document.getElementById(id); };

  // Sticky nav border
  var nav = $('nav');
  var onScroll = function () { nav.classList.toggle('scrolled', window.scrollY > 8); };
  window.addEventListener('scroll', onScroll, { passive: true }); onScroll();

  // Nav dropdowns: open on hover (desktop) or click/keyboard; close on outside click or Escape
  var dds = document.querySelectorAll('.dd');
  function closeAll(except) {
    dds.forEach(function (d) { if (d !== except) { d.classList.remove('open'); d.querySelector('button').setAttribute('aria-expanded', 'false'); } });
  }
  dds.forEach(function (d) {
    var btn = d.querySelector('button');
    var set = function (on) { closeAll(d); d.classList.toggle('open', on); btn.setAttribute('aria-expanded', on ? 'true' : 'false'); };
    btn.addEventListener('click', function () { set(!d.classList.contains('open')); });
    d.addEventListener('mouseenter', function () { if (window.matchMedia('(hover: hover)').matches) set(true); });
    d.addEventListener('mouseleave', function () { if (window.matchMedia('(hover: hover)').matches) set(false); });
    d.querySelectorAll('.dd-menu a').forEach(function (a) { a.addEventListener('click', function () { set(false); }); });
  });
  document.addEventListener('click', function (e) { if (!e.target.closest('.dd')) closeAll(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeAll(); setMenu(false); } });

  // Mobile menu
  var burger = $('burger'), mnav = $('mnav');
  function setMenu(on) {
    mnav.hidden = !on; burger.setAttribute('aria-expanded', on ? 'true' : 'false');
    burger.setAttribute('aria-label', on ? 'Close menu' : 'Open menu'); nav.classList.toggle('menu-open', on);
  }
  burger.addEventListener('click', function () { setMenu(mnav.hidden); });
  mnav.querySelectorAll('a').forEach(function (a) { a.addEventListener('click', function () { setMenu(false); }); });

  // Reveal on scroll
  var rv = document.querySelectorAll('.rv');
  if ('IntersectionObserver' in window && !reduce) {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { rootMargin: '0px 0px -8% 0px' });
    rv.forEach(function (el, i) { el.style.transitionDelay = (i % 3) * 70 + 'ms'; io.observe(el); });
  } else rv.forEach(function (el) { el.classList.add('in'); });

  // ---------- Call console demo (home page only) ----------
  if ($('demo')) (function () {
    // Each scene: who is calling, the outcome steps, and a script.
    // Script items: ['ai'|'caller', text] are spoken lines; ['step', n] ticks outcome step n;
    // ['sys', text, tone] is a system event line in the transcript; ['status', key, label] updates the header chip.
    var SCENES = [
      {
        av: 'ML', name: 'Maria Lopez', meta: 'Pine Street Plumbing · Tue 9:14 a.m.',
        steps: ['Answered on first ring', 'Details captured', 'Booked in Jobber · Tue 9–11', 'Owner replied YES'],
        script: [
          ['step', 0],
          ['ai', 'Thanks for calling Pine Street Plumbing. How can I help?'],
          ['caller', 'My water heater is leaking a little. Not an emergency, but can someone come Tuesday morning?'],
          ['ai', 'Sure. I have Tuesday between 9 and 11. What’s the address?'],
          ['caller', '12 Oak Street.'],
          ['step', 1],
          ['ai', 'Got it. I’ve booked Tuesday 9 to 11 and sent it to Dave to confirm.'],
          ['sys', 'book_job → Jobber · Water heater · Tue 9–11', 'ok'],
          ['step', 2],
          ['status', 'ok', 'Booked'],
          ['sys', 'SMS from owner: “YES”', 'ok'],
          ['step', 3]
        ]
      },
      {
        av: 'JC', name: 'Jim Carter', meta: 'Pine Street Plumbing · Sat 2:14 a.m.',
        steps: ['Answered on first ring', 'Emergency detected', 'Transferred to owner’s cell', 'Owner connected in 4s'],
        script: [
          ['step', 0],
          ['ai', 'Pine Street Plumbing, how can I help?'],
          ['caller', 'A pipe just burst in my basement. There’s water everywhere!'],
          ['sys', 'Emergency matched: “burst”, “water everywhere”', 'bad'],
          ['step', 1],
          ['status', 'bad', 'Emergency'],
          ['ai', 'I’m connecting you to the owner right now. Please stay on the line.'],
          ['sys', 'Transferring → owner’s cell', 'bad'],
          ['step', 2],
          ['status', 'ok', 'Transferred'],
          ['step', 3]
        ]
      },
      {
        av: 'AR', name: 'Ana Ruiz', meta: 'Comfort Air HVAC · Thu 6:05 p.m.',
        steps: ['Answered on first ring', 'Spanish detected, switched', 'Booked in Jobber · Wed 8–10', 'Confirmation texted'],
        script: [
          ['step', 0],
          ['ai', 'Thanks for calling Comfort Air. How can I help?'],
          ['caller', 'Hola, la calefacción no funciona desde ayer.'],
          ['sys', 'Spanish detected · switching language', 'info'],
          ['step', 1],
          ['ai', 'Claro, con gusto le ayudo. ¿Podemos ir mañana de 8 a 10?'],
          ['caller', 'Sí, perfecto.'],
          ['ai', 'Listo. Le envío la confirmación por mensaje.'],
          ['step', 2],
          ['status', 'ok', 'Booked'],
          ['step', 3]
        ]
      }
    ];

    var tx = $('ccTx'), stepsEl = $('ccSteps'), canvas = $('ccWave');
    var tabs = document.querySelectorAll('.cc-tabs button');
    var run = 0, scene = 0, auto = true, timer = null, clockT = null, secs = 0;
    var speaker = null; // 'ai' | 'caller' | null

    function wait(ms) { return new Promise(function (r) { timer = setTimeout(r, reduce ? 0 : ms); }); }
    function setStatus(k, label) { $('ccStatus').dataset.k = k; $('ccStatusT').textContent = label; }
    function setSpeaker(who) {
      speaker = who;
      $('ccSpeaker').textContent = who === 'ai' ? 'Receptionist speaking' : who === 'caller' ? 'Caller speaking' : 'Listening';
      $('ccSpeaker').dataset.k = who || '';
    }

    // Waveform: mirrored bars, eased toward a target amplitude that depends on who is speaking.
    var ctx = canvas.getContext('2d'), amp = 0, phase = 0, dpr = Math.min(window.devicePixelRatio || 1, 2);
    function sizeCanvas() {
      var r = canvas.getBoundingClientRect();
      canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
    }
    function draw() {
      var w = canvas.width, h = canvas.height, bars = 56, gap = w / bars, bw = Math.max(2 * dpr, gap * 0.45);
      var target = speaker ? 1 : 0.06;
      amp += (target - amp) * 0.12; phase += 0.09;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = speaker === 'caller' ? '#7c8699' : '#dc790a';
      for (var i = 0; i < bars; i++) {
        var x = i * gap + (gap - bw) / 2;
        var env = Math.sin(Math.PI * (i + 0.5) / bars); // taper the ends
        var n = Math.sin(i * 0.55 + phase) * 0.5 + Math.sin(i * 0.23 - phase * 1.7) * 0.35 + Math.sin(i * 1.3 + phase * 2.3) * 0.15;
        var bh = Math.max(2 * dpr, (0.15 + Math.abs(n)) * env * amp * h * 0.9);
        var y = (h - bh) / 2, rr = bw / 2;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, rr); else ctx.rect(x, y, bw, bh);
        ctx.fill();
      }
      if (!reduce) requestAnimationFrame(draw);
    }

    function renderSteps(list) {
      stepsEl.innerHTML = list.map(function (t) { return '<li><i></i><span>' + t + '</span></li>'; }).join('');
    }
    function tickStep(n) { var li = stepsEl.children[n]; if (li) li.classList.add('done'); }
    function trim() { while (tx.children.length > 4) tx.removeChild(tx.firstChild); }

    async function speak(who, text, my) {
      setSpeaker(who);
      var row = document.createElement('div');
      row.className = 'cc-line ' + who;
      row.innerHTML = '<span class="cc-who-l">' + (who === 'ai' ? 'Receptionist' : 'Caller') + '</span><p></p>';
      tx.appendChild(row); trim();
      var p = row.querySelector('p'), words = text.split(' ');
      if (reduce) p.textContent = text;
      else for (var i = 0; i < words.length; i++) {
        if (my !== run) return;
        var s = document.createElement('span'); s.textContent = (i ? ' ' : '') + words[i]; p.appendChild(s);
        await wait(who === 'ai' ? 95 : 110);
      }
      setSpeaker(null);
      await wait(650);
    }

    async function play(i) {
      var my = ++run, S = SCENES[i];
      scene = i; clearTimeout(timer); clearInterval(clockT);
      tabs.forEach(function (b, k) { b.setAttribute('aria-selected', k === i ? 'true' : 'false'); });
      $('ccAv').textContent = S.av; $('ccName').textContent = S.name; $('ccMeta').textContent = S.meta;
      setStatus('live', 'Live'); setSpeaker(null); tx.innerHTML = ''; renderSteps(S.steps);
      secs = 0; $('ccTime').textContent = '0:00';
      clockT = setInterval(function () { secs++; $('ccTime').textContent = Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0'); }, 1000);
      await wait(400);
      for (var k = 0; k < S.script.length; k++) {
        if (my !== run) return;
        var L = S.script[k];
        if (L[0] === 'step') { tickStep(L[1]); await wait(250); }
        else if (L[0] === 'status') setStatus(L[1], L[2]);
        else if (L[0] === 'sys') {
          var r = document.createElement('div'); r.className = 'cc-sys ' + (L[2] || ''); r.textContent = L[1];
          tx.appendChild(r); trim(); await wait(700);
        } else await speak(L[0], L[1], my);
      }
      clearInterval(clockT);
      if (my !== run) return;
      await wait(3200);
      if (auto && my === run) play((i + 1) % SCENES.length);
    }

    tabs.forEach(function (b) { b.addEventListener('click', function () { auto = false; play(+b.dataset.s); }); });
    var hear = $('playDemo');
    if (hear) hear.addEventListener('click', function () { auto = true; play(scene); });

    // /?call=es#demo (from the announcement bar) starts on the Spanish call
    var first = { es: 2, emergency: 1 }[new URLSearchParams(location.search).get('call')] || 0;
    if (first) auto = false;
    sizeCanvas(); window.addEventListener('resize', sizeCanvas);
    draw();
    var started = false;
    var start = function () { if (!started) { started = true; play(first); } };
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (es, o) { if (es[0].isIntersecting) { start(); o.disconnect(); } }).observe($('demo'));
    } else start();
  })();

  // ---------- Calculator (shops page) ----------
  if ($('cMissed')) (function () {
  var fmt = function (n) { return '$' + Math.round(n).toLocaleString('en-US'); };
  var cM = $('cMissed'), cV = $('cValue'), cR = $('cRate');
  function fill(input) {
    var p = (input.value - input.min) / (input.max - input.min) * 100;
    input.style.background = 'linear-gradient(90deg, #dc790a ' + p + '%, #252e44 ' + p + '%)';
  }
  function calc() {
    $('oMissed').textContent = cM.value;
    $('oValue').textContent = fmt(cV.value);
    $('oRate').textContent = cR.value + '%';
    var month = cM.value * 4.33 * cV.value * (cR.value / 100);
    $('cMonth').textContent = fmt(month);
    $('cYear').textContent = fmt(month * 12);
    [cM, cV, cR].forEach(fill);
  }
  [cM, cV, cR].forEach(function (i) { i.addEventListener('input', calc); });
  calc();
  })();

  // ---------- White-label preview (agencies page) ----------
  if ($('wlName')) (function () {
  var nameIn = $('wlName'), prev = $('wlPrev');
  function brand() {
    var n = nameIn.value.trim() || 'Your Agency';
    $('wlTitle').textContent = n; $('wlGreet').textContent = n;
    $('wlMark').textContent = n.charAt(0).toUpperCase();
  }
  nameIn.addEventListener('input', brand);
  document.querySelectorAll('.sw button').forEach(function (b) {
    b.addEventListener('click', function () {
      document.querySelectorAll('.sw button').forEach(function (x) { x.setAttribute('aria-pressed', 'false'); });
      b.setAttribute('aria-pressed', 'true');
      prev.style.setProperty('--bc', b.dataset.c);
    });
  });
  })();
})();
