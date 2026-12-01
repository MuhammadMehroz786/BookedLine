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

  // ---------- Hero phone (home page only) ----------
  // Magic UI "iPhone" frame + a plain-JS port of Magic UI "AnimatedList": notifications are revealed one at a
  // time, newest on top, each popping in with a spring scale while the others slide down.
  if ($('demo')) (function () {
    var SCENES = [
      {
        date: 'Tuesday, December 1', time: '9:14',
        items: [
          { icon: '📞', color: '#dc790a', name: 'BookedLine', when: 'now', text: 'Answered Maria Lopez · water heater leak, not urgent' },
          { icon: '🗓️', color: '#12a150', name: 'New job booked', when: 'now', text: 'Tue 9–11 · 12 Oak St. Reply YES to confirm.' },
          { icon: '💬', color: '#2563eb', name: 'You replied', when: 'now', text: 'YES' },
          { icon: '✅', color: '#151b2a', name: 'Jobber', when: 'now', text: 'Job confirmed · Water heater repair · Tue 9–11' }
        ]
      },
      {
        date: 'Saturday, December 5', time: '2:14',
        items: [
          { icon: '🚨', color: '#e5383b', name: 'Emergency call', when: 'now', text: 'Jim Carter · burst pipe, basement flooding' },
          { icon: '📲', color: '#dc790a', name: 'Transferring to you', when: 'now', text: 'BookedLine is connecting the caller to your cell' },
          { icon: '✅', color: '#12a150', name: 'Connected in 4s', when: 'now', text: 'Transcript saved to your dashboard' }
        ]
      },
      {
        date: 'Thursday, December 3', time: '6:05',
        items: [
          { icon: '🇪🇸', color: '#2563eb', name: 'Call in Spanish', when: 'now', text: 'Ana Ruiz · la calefacción no funciona' },
          { icon: '🗓️', color: '#12a150', name: 'New job booked', when: 'now', text: 'Wed 8–10 · booked in Spanish. Reply YES.' },
          { icon: '💬', color: '#2563eb', name: 'You replied', when: 'now', text: 'YES' },
          { icon: '✅', color: '#151b2a', name: 'Confirmation sent', when: 'now', text: 'Ana got her confirmation text in Spanish' }
        ]
      }
    ];
    var DELAY = 1400;
    var list = $('alist'), tabs = document.querySelectorAll('.ph-tabs button');
    var run = 0, scene = 0, auto = true, timer = null;

    function wait(ms) { return new Promise(function (r) { timer = setTimeout(r, reduce ? 0 : ms); }); }
    function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

    function notification(n) {
      var wrap = document.createElement('div');
      wrap.className = 'al-item';
      wrap.innerHTML = '<figure class="al-card"><div class="al-row">' +
        '<div class="al-icon" style="background:' + n.color + '"><span>' + n.icon + '</span></div>' +
        '<div class="al-body"><figcaption><span class="al-name">' + esc(n.name) + '</span><span class="al-dot">·</span><span class="al-when">' + esc(n.when) + '</span></figcaption>' +
        '<p>' + esc(n.text) + '</p></div></div></figure>';
      return wrap;
    }

    async function play(i) {
      var my = ++run, S = SCENES[i];
      scene = i; clearTimeout(timer);
      hint();
      tabs.forEach(function (b, k) { b.setAttribute('aria-selected', k === i ? 'true' : 'false'); });
      $('lsDate').textContent = S.date; $('lsTime').textContent = S.time; $('lsBarTime').textContent = S.time;
      list.innerHTML = '';
      await wait(500);
      for (var k = 0; k < S.items.length; k++) {
        if (my !== run) return;
        var el = notification(S.items[k]);
        list.insertBefore(el, list.firstChild);
        // next frame: trigger the enter transition
        requestAnimationFrame(function (e) { return function () { requestAnimationFrame(function () { e.classList.add('in'); }); }; }(el));
        if (reduce) el.classList.add('in');
        await wait(DELAY);
      }
      if (my !== run) return;
      await wait(3000);
      if (auto && my === run) play((i + 1) % SCENES.length);
    }

    // ---- Live demo: a real call with the scenario's receptionist, shown as notifications on the phone.
    var LIVE = [
      { s: 'routine', hint: 'Call a real AI receptionist. Try “my water heater is leaking, how much to fix it and can you come tomorrow?”' },
      { s: 'emergency', hint: 'It’s 2 a.m. and the office is closed. Try “a pipe just burst and water’s everywhere!” and hear it reach the owner.' },
      { s: 'spanish', hint: 'Talk to it in Spanish. Try “Hola, mi calentador de agua está goteando, ¿cuánto cuesta?”' }
    ];
    var liveBox = $('liveTry'), liveBtn = $('liveBtn'), liveLabel = $('liveLabel'), liveHint = $('liveHint');
    var call = null, connecting = false, lines = {};
    var canCall = !!(window.startTestCall && navigator.mediaDevices && window.AudioWorkletNode && window.WebSocket);
    if (!canCall && liveBox) liveBox.hidden = true;

    function hint() { if (liveHint && !call) liveHint.textContent = LIVE[scene].hint; }
    function push(n, cls) {
      var el = notification(n);
      if (cls) el.classList.add(cls);
      list.insertBefore(el, list.firstChild);
      requestAnimationFrame(function () { requestAnimationFrame(function () { el.classList.add('in'); }); });
      if (reduce) el.classList.add('in');
      while (list.children.length > 6) list.removeChild(list.lastChild);
      return el;
    }
    function setText(el, text) { var p = el.querySelector('p'); if (p) p.textContent = text; }
    function clock() {
      var d = new Date(), h = d.getHours() % 12 || 12, m = ('0' + d.getMinutes()).slice(-2);
      return { date: d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }), time: h + ':' + m };
    }
    function liveUi(on) {
      liveBox.classList.toggle('on', on);
      liveLabel.textContent = on ? 'Hang up' : 'Try it live';
      if (!on) hint();
    }

    async function goLive() {
      if (call) { call.hangup(); return; }
      if (connecting) return;
      connecting = true;
      run++; auto = false; clearTimeout(timer);
      var i = scene, c = i === 1 ? { date: 'Saturday, December 5', time: '2:14' } : clock();
      $('lsDate').textContent = c.date; $('lsTime').textContent = c.time; $('lsBarTime').textContent = c.time;
      list.innerHTML = ''; lines = {};
      var st = push({ icon: '📞', color: '#dc790a', name: 'Rivera Plumbing', when: 'now', text: 'Checking the line…' });
      try {
        var r = await fetch('/api/demo', { cache: 'no-store' }).then(function (x) { return x.json(); });
        if (!r.available) {
          setText(st, { budget: 'The live demo has been used up for now. Sign up to try it with your own shop.', busy: 'Both demo lines are busy. Try again in a minute.' }[r.reason] || 'The live demo is not available right now.');
          connecting = false; return;
        }
        setText(st, 'Allow the microphone to start the call. Calls end after ' + (r.maxMinutes || 3) + ' minutes.');
        call = await window.startTestCall(null, {
          onStatus: function (t) { setText(st, /Live/.test(t) ? 'Connected. Start talking.' : t); },
          onTranscript: function (role, text, index) {
            var el = lines[index];
            if (!el) {
              el = lines[index] = role === 'caller'
                ? push({ icon: '🗣️', color: '#4b5563', name: 'You', when: 'now', text: text }, 'live-line')
                : push({ icon: '📞', color: '#dc790a', name: 'Alex · receptionist', when: 'now', text: text }, 'live-line');
            } else setText(el, text);
          },
          onTool: function (name, a) {
            if (name === 'book_job') push({ icon: '🗓️', color: '#12a150', name: 'New job booked', when: 'now', text: (a.window || 'Visit booked') + (a.problem ? ' · ' + a.problem : '') + '. Reply YES to confirm.' });
          },
          onEnd: function (reason) {
            reason = String(reason || '');
            if (/transferred/.test(reason)) push({ icon: '🚨', color: '#e5383b', name: 'Transferring to you', when: 'now', text: 'Emergency. On a real line your cell rings now, at any hour.' });
            else if (/^error/.test(reason)) setText(st, reason.replace(/^error:\s*/, ''));
            else push({ icon: '✅', color: '#151b2a', name: 'Call ended', when: 'now', text: 'On a real line the transcript and summary land in your dashboard.' });
            call = null; liveUi(false);
          }
        }, { demo: LIVE[i].s, hd: true });
        liveUi(true);
      } catch (e) {
        setText(st, e && e.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow it and try again.' : 'Could not start the call. Please try again.');
        call = null; liveUi(false);
      }
      connecting = false;
    }
    if (liveBtn && canCall) liveBtn.addEventListener('click', goLive);

    tabs.forEach(function (b) { b.addEventListener('click', function () { if (call) return; auto = false; play(+b.dataset.s); hint(); }); });
    var hear = $('playDemo');
    if (hear) hear.addEventListener('click', function () { if (call || connecting) return; auto = true; play(scene); });

    // /?call=es#demo (from the announcement bar) starts on the Spanish scenario
    var first = { es: 2, emergency: 1 }[new URLSearchParams(location.search).get('call')] || 0;
    if (first) auto = false;
    var started = false;
    var start = function () { if (!started) { started = true; play(first); } };
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (es, o) { if (es[0].isIntersecting) { start(); o.disconnect(); } }).observe($('demo'));
    } else start();
  })();

  // ---------- "How it works" beams (home + product) ----------
  // Port of Magic UI AnimatedBeam: a faint base path plus a gradient that sweeps along it.
  // Paths are recomputed only when the layout changes; the sweep is a native SVG animation (no per-frame JS).
  if ($('flow')) (function () {
    var flow = $('flow'), svg = $('flBeams'), NS = 'http://www.w3.org/2000/svg';
    var LINKS = [
      ['flCall', 'flHub', 0], ['flMissed', 'flHub', 0.6], ['flForm', 'flHub', 1.2],
      ['flHub', 'flCell', 0.3], ['flHub', 'flJobber', 0.9], ['flHub', 'flSms', 1.5], ['flHub', 'flDash', 2.1]
    ];
    var built = false, paths = [];
    function center(id) {
      var c = flow.getBoundingClientRect(), r = document.querySelector('#' + id + ' .fl-dot').getBoundingClientRect();
      return { x: r.left - c.left + r.width / 2, y: r.top - c.top + r.height / 2 };
    }
    function el(tag, attrs) { var e = document.createElementNS(NS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); return e; }
    function build() {
      var defs = svg.querySelector('defs');
      LINKS.forEach(function (L, i) {
        var id = 'flg' + i;
        var g = el('linearGradient', { id: id, gradientUnits: 'userSpaceOnUse', x1: '0%', x2: '0%', y1: '0%', y2: '0%' });
        [['0', '#dc790a', '0'], ['0', '#dc790a', '1'], ['32.5%', '#f0a04b', '1'], ['100%', '#f0a04b', '0']].forEach(function (s) {
          g.appendChild(el('stop', { offset: s[0], 'stop-color': s[1], 'stop-opacity': s[2] }));
        });
        if (!reduce) [['x1', '10%;110%'], ['x2', '0%;100%']].forEach(function (a) {
          g.appendChild(el('animate', { attributeName: a[0], values: a[1], dur: '5s', begin: L[2] + 's', repeatCount: 'indefinite',
            calcMode: 'spline', keyTimes: '0;1', keySplines: '0.16 1 0.3 1' }));
        });
        defs.appendChild(g);
        var base = el('path', { stroke: '#151b2a', 'stroke-width': 2, 'stroke-opacity': 0.12, 'stroke-linecap': 'round', fill: 'none' });
        var glow = el('path', { stroke: 'url(#' + id + ')', 'stroke-width': 2, 'stroke-linecap': 'round', fill: 'none' });
        svg.appendChild(base); svg.appendChild(glow); paths.push([base, glow]);
      });
      built = true;
    }
    function layout() {
      if (!built) build();
      var w = flow.clientWidth, h = flow.clientHeight;
      svg.setAttribute('width', w); svg.setAttribute('height', h); svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      LINKS.forEach(function (L, i) {
        var a = center(L[0]), b = center(L[1]);
        var d = 'M ' + a.x + ',' + a.y + ' Q ' + (a.x + b.x) / 2 + ',' + a.y + ' ' + b.x + ',' + b.y;
        paths[i][0].setAttribute('d', d); paths[i][1].setAttribute('d', d);
      });
    }
    if ('ResizeObserver' in window) new ResizeObserver(layout).observe(flow); else window.addEventListener('resize', layout);
    window.addEventListener('load', layout);
    layout();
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
