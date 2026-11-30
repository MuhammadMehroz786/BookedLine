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

  // ---------- Home scroll journey ----------
  // A 3D phone (Magic UI iPhone frame + AnimatedList notifications) rides a curved path down the page.
  // It is sticky in the viewport; scroll position decides which side it sits on, how it is rotated,
  // and which scene its screen shows. Below 1000px it stays in the hero and cycles the scenes on a timer.
  if ($('journey')) (function () {
    var SCENES = [
      { wall: 'day', date: 'Tuesday, December 1', time: '9:14', items: [
        { icon: '📞', color: '#dc790a', name: 'BookedLine', text: 'Answered Maria Lopez · water heater leak' },
        { icon: '📞', color: '#dc790a', name: 'BookedLine', text: 'Answered Tom Becker · AC tune-up quote' },
        { icon: '💬', color: '#2563eb', name: 'Text-back sent', text: 'Dropped call from (555) 014-2290' }
      ] },
      { wall: 'night', date: 'Saturday, December 5', time: '2:14', items: [
        { icon: '🚨', color: '#e5383b', name: 'Emergency call', text: 'Jim Carter · burst pipe, basement flooding' },
        { icon: '📲', color: '#dc790a', name: 'Transferring to you', text: 'Connecting the caller to your cell now' },
        { icon: '✅', color: '#12a150', name: 'Connected in 4s', text: 'Transcript saved to your dashboard' }
      ] },
      { wall: 'day', date: 'Tuesday, December 1', time: '9:16', items: [
        { icon: '🗓️', color: '#12a150', name: 'New job booked', text: 'Tue 9–11 · 12 Oak St. Reply YES to confirm.' },
        { icon: '💬', color: '#2563eb', name: 'You replied', text: 'YES' },
        { icon: '✅', color: '#151b2a', name: 'Jobber', text: 'Job confirmed · Water heater repair' }
      ] },
      { wall: 'eve', date: 'Thursday, December 3', time: '6:05', items: [
        { icon: '🇪🇸', color: '#2563eb', name: 'Call in Spanish', text: 'Ana Ruiz · la calefacción no funciona' },
        { icon: '🗓️', color: '#12a150', name: 'New job booked', text: 'Wed 8–10 · booked in Spanish' },
        { icon: '✅', color: '#151b2a', name: 'Confirmation sent', text: 'Ana got her text in Spanish' }
      ] },
      { wall: 'app', date: '', time: '5:42', items: [] }
    ];
    var SIDE = { right: 0.76, left: 0.24 }, ANGLE = { right: -22, left: 22 };
    var DELAY = 1100;

    var J = $('journey'), sticky = $('jSticky'), stage = $('stage'), tilt = $('tilt'), ls = $('ls'), list = $('alist');
    var steps = [].slice.call(J.querySelectorAll('.j-step'));
    var copies = steps.map(function (s) { return s.querySelector('.j-copy'); });
    var trackPath = J.querySelector('.j-track path'), progPath = J.querySelector('.j-prog path'), progSvg = J.querySelector('.j-prog');
    var wide = window.matchMedia('(min-width: 1001px)');
    var centers = [], xs = [], sides = [], H = 0;
    var cur = { x: null, ry: 0, rx: 0, rz: 0, sc: 1 }, mouse = { x: 0, y: 0 };
    var scene = -1, run = 0, timer = null, autoTimer = null, rafOn = false, visible = false;

    function clamp(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
    function lerp(a, b, t) { return a + (b - a) * t; }
    function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
    function wait(ms) { return new Promise(function (r) { timer = setTimeout(r, reduce ? 0 : ms); }); }

    // ---- Screen content (port of Magic UI AnimatedList: newest on top, spring in, the rest slide down)
    function card(n) {
      var w = document.createElement('div');
      w.className = 'al-item';
      w.innerHTML = '<figure class="al-card"><div class="al-row"><div class="al-icon" style="background:' + n.color + '"><span>' + n.icon + '</span></div>' +
        '<div class="al-body"><figcaption><span class="al-name">' + esc(n.name) + '</span><span class="al-dot">·</span><span class="al-when">now</span></figcaption><p>' + esc(n.text) + '</p></div></div></figure>';
      return w;
    }
    async function setScene(i) {
      if (i === scene) return;
      scene = i;
      var my = ++run, S = SCENES[i];
      clearTimeout(timer);
      ls.dataset.scene = S.wall;
      $('lsBarTime').textContent = S.time;
      steps.forEach(function (s, k) { s.classList.toggle('on', k === i); });
      if (S.wall === 'app') return;
      $('lsDate').textContent = S.date; $('lsTime').textContent = S.time;
      list.innerHTML = '';
      await wait(350);
      for (var k = 0; k < S.items.length; k++) {
        if (my !== run) return;
        var el = card(S.items[k]);
        list.insertBefore(el, list.firstChild);
        if (reduce) el.classList.add('in');
        else requestAnimationFrame((function (e) { return function () { requestAnimationFrame(function () { e.classList.add('in'); }); }; })(el));
        await wait(DELAY);
      }
    }

    // ---- Geometry: where each step is, and the path that links them
    function hold(i) { return i === 0 ? [0.42, 0.9] : [0.25, 0.75]; } // the phone waits near a step, then crosses
    function at(y) {
      var n = centers.length;
      if (y <= centers[0]) return { x: xs[0], i: 0, s: 0 };
      if (y >= centers[n - 1]) return { x: xs[n - 1], i: n - 2, s: 1 };
      var i = 0; while (i < n - 2 && y > centers[i + 1]) i++;
      var t = (y - centers[i]) / (centers[i + 1] - centers[i]), h = hold(i);
      var u = clamp((t - h[0]) / (h[1] - h[0])), s = u * u * (3 - 2 * u);
      return { x: lerp(xs[i], xs[i + 1], s), i: i, s: s };
    }
    function measure() {
      var W = J.clientWidth, wrapW = Math.min(1180, W - 40), left = (W - wrapW) / 2;
      H = J.offsetHeight;
      centers = steps.map(function (s) { return s.offsetTop + s.offsetHeight / 2; });
      sides = steps.map(function (s) { return s.dataset.phone; });
      xs = sides.map(function (sd) { return left + wrapW * SIDE[sd]; });
      var d = '', y0 = centers[0], y1 = centers[centers.length - 1];
      for (var y = y0; y <= y1; y += 10) d += (d ? 'L' : 'M') + at(y).x.toFixed(1) + ' ' + y.toFixed(1);
      [trackPath, progPath].forEach(function (p) { p.setAttribute('d', d); p.ownerSVGElement.setAttribute('viewBox', '0 0 ' + W + ' ' + H); });
    }

    // ---- Frame loop (only while the journey is on screen, desktop layout)
    function frame() {
      if (!rafOn) return;
      var sr = sticky.getBoundingClientRect(), jr = J.getBoundingClientRect();
      var yc = sr.top + sr.height / 2 - jr.top, P = at(yc);
      var a0 = ANGLE[sides[P.i]], a1 = ANGLE[sides[P.i + 1]], swoop = Math.sin(Math.PI * P.s), dir = a1 > a0 ? 1 : -1;
      var tx = P.x - stage.offsetWidth / 2;
      var ry = lerp(a0, a1, P.s) + mouse.x * 7, rx = 6 + swoop * 9 - mouse.y * 5, rz = -dir * swoop * 5, sc = 1 - swoop * 0.07;
      var k = reduce || cur.x === null ? 1 : 0.16;
      cur.x = lerp(cur.x === null ? tx : cur.x, tx, k); cur.ry = lerp(cur.ry, ry, k); cur.rx = lerp(cur.rx, rx, k);
      cur.rz = lerp(cur.rz, rz, k); cur.sc = lerp(cur.sc, sc, k);
      stage.style.transform = 'translate3d(' + cur.x.toFixed(2) + 'px,0,0)';
      tilt.style.transform = 'rotateY(' + cur.ry.toFixed(2) + 'deg) rotateX(' + cur.rx.toFixed(2) + 'deg) rotateZ(' + cur.rz.toFixed(2) + 'deg) scale(' + cur.sc.toFixed(3) + ')';
      progSvg.style.clipPath = 'inset(0 0 ' + Math.max(0, H - yc).toFixed(0) + 'px 0)';
      // Copy fades out as the phone leaves a step and in as it arrives, so the phone never crosses visible text
      for (var c = 0; c < copies.length; c++) {
        var o = c === P.i ? 1 - clamp(P.s / 0.35) : c === P.i + 1 ? clamp((P.s - 0.6) / 0.4) : 0;
        if (c === 0 && yc <= centers[0]) o = 1;
        copies[c].style.opacity = o.toFixed(3);
        copies[c].style.transform = 'translate3d(0,' + ((1 - o) * 14).toFixed(1) + 'px,0)';
        copies[c].style.pointerEvents = o < 0.5 ? 'none' : '';
      }
      // nearest step decides the scene
      var best = 0, bd = Infinity;
      for (var i = 0; i < centers.length; i++) { var dd = Math.abs(centers[i] - yc); if (dd < bd) { bd = dd; best = i; } }
      setScene(best);
      requestAnimationFrame(frame);
    }
    function autoCycle() {
      clearTimeout(autoTimer);
      var next = (scene + 1) % SCENES.length;
      setScene(next);
      autoTimer = setTimeout(autoCycle, SCENES[next].items.length * DELAY + 3600);
    }
    function sync() {
      var on = wide.matches && visible;
      clearTimeout(autoTimer);
      if (wide.matches) measure();
      else {
        stage.style.transform = ''; tilt.style.transform = ''; cur.x = null;
        copies.forEach(function (c) { c.style.opacity = ''; c.style.transform = ''; c.style.pointerEvents = ''; });
      }
      if (on && !rafOn) { rafOn = true; requestAnimationFrame(frame); }
      if (!on) rafOn = false;
      if (!wide.matches && visible) { if (scene < 0) setScene(0); autoTimer = setTimeout(autoCycle, 5200); }
    }

    if (!reduce) window.addEventListener('mousemove', function (e) {
      mouse.x = e.clientX / window.innerWidth - 0.5; mouse.y = e.clientY / window.innerHeight - 0.5;
    }, { passive: true });
    window.addEventListener('resize', sync);
    window.addEventListener('load', sync); // fonts and images can change step heights
    if (wide.addEventListener) wide.addEventListener('change', sync);
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (es) { visible = es[0].isIntersecting; sync(); }).observe(J);
    } else { visible = true; sync(); }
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
