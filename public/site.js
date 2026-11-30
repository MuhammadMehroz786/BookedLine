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

  // ---------- Phone demo (home page only) ----------
  if ($('demo')) (function () {
  var ICONS = {
    cal: '<svg><use href="#i-cal"/></svg>',
    bolt: '<svg><use href="#i-bolt"/></svg>',
    msg: '<svg><use href="#i-msg"/></svg>',
    globe: '<svg><use href="#i-globe"/></svg>'
  };
  var SCENES = [
    {
      who: 'Pine Street Plumbing',
      lines: [
        ['ai', 'Thanks for calling Pine Street Plumbing. How can I help?'],
        ['caller', 'Hi, my water heater is leaking a little. Not an emergency, but can someone come Tuesday morning?'],
        ['ai', 'Sure. I have Tuesday between 9 and 11. What\'s the address?'],
        ['caller', '12 Oak Street.'],
        ['ai', 'Got it, 12 Oak Street, Tuesday 9 to 11. I\'m sending that to Dave to confirm now.'],
        ['sys ok', 'book_job → Jobber · Water heater · Tue 9–11'],
        ['toast', '#12a150', 'cal', 'Booked in Jobber', 'Maria Lopez · Tue 9–11 · 12 Oak St'],
        ['sys', 'SMS → owner · reply YES to confirm'],
        ['toast', '#2563eb', 'msg', 'Dave replied YES', 'Job confirmed · customer notified']
      ]
    },
    {
      who: 'Pine Street Plumbing · 2:14 a.m.',
      lines: [
        ['ai', 'Pine Street Plumbing, how can I help?'],
        ['caller', 'A pipe just burst in my basement. There\'s water everywhere!'],
        ['sys bad', 'EMERGENCY detected · "burst" · "water everywhere"'],
        ['ai', 'That\'s an emergency. I\'m connecting you to the owner right now. Please stay on the line.'],
        ['toast', '#e5383b', 'bolt', 'Transferring to owner', 'Dave\'s cell · ringing…'],
        ['sys ok', 'Transferred · connected in 4s'],
        ['toast', '#12a150', 'bolt', 'Emergency handled', 'Owner connected at 2:14 a.m.']
      ]
    },
    {
      who: 'Comfort Air HVAC',
      lines: [
        ['ai', 'Thanks for calling Comfort Air. How can I help?'],
        ['caller', 'Hola, la calefacción no funciona desde ayer.'],
        ['sys', 'Spanish detected · switching language'],
        ['ai', 'Claro, con gusto le ayudo. ¿Hay alguien en casa con frío extremo o es posible esperar a mañana?'],
        ['caller', 'Podemos esperar a mañana por la mañana.'],
        ['ai', 'Perfecto. Mañana de 8 a 10. Le envío la confirmación por mensaje.'],
        ['toast', '#2563eb', 'globe', 'Reservado en español', 'Ana Ruiz · Wed 8–10']
      ]
    }
  ];

  var feed = $('feed'), wave = $('wave'), toast = $('toast');
  var run = 0, scene = 0, timer = null, clock = null, secs = 0, auto = true;

  function wait(ms) { return new Promise(function (r) { timer = setTimeout(r, reduce ? 0 : ms); }); }
  function el(cls, html) { var d = document.createElement('div'); d.className = 'msg ' + cls; d.innerHTML = html; return d; }
  function trim() { while (feed.children.length > 7) feed.removeChild(feed.firstChild); }
  function showToast(color, icon, t, s) {
    $('toastIcon').style.background = color; $('toastIcon').innerHTML = ICONS[icon];
    $('toastT').textContent = t; $('toastS').textContent = s;
    toast.classList.add('show');
  }

  async function play(i) {
    var my = ++run;
    scene = i;
    clearTimeout(timer); clearInterval(clock);
    pick.value = String(i);
    feed.innerHTML = ''; toast.classList.remove('show');
    $('callWho').textContent = SCENES[i].who;
    secs = 0; $('callTime').textContent = '00:00';
    clock = setInterval(function () { secs++; $('callTime').textContent = '00:' + String(secs).padStart(2, '0'); }, 1000);
    var lines = SCENES[i].lines;
    await wait(500);
    for (var k = 0; k < lines.length; k++) {
      if (my !== run) return;
      var L = lines[k];
      if (L[0] === 'toast') {
        showToast(L[1], L[2], L[3], L[4]);
        await wait(2200); if (my !== run) return;
        toast.classList.remove('show');
        await wait(500);
        continue;
      }
      var who = L[0];
      if (who === 'ai' || who === 'caller') {
        var label = who === 'ai' ? 'Receptionist' : 'Caller';
        var t = el(who, '<small>' + label + '</small><span class="typing"><i></i><i></i><i></i></span>');
        feed.appendChild(t); trim();
        wave.classList.toggle('on', who === 'ai');
        await wait(Math.min(1600, 500 + L[1].length * 14)); if (my !== run) return;
        t.innerHTML = '<small>' + label + '</small>' + L[1];
        wave.classList.remove('on');
        await wait(900 + L[1].length * 18);
      } else {
        feed.appendChild(el(who, L[1])); trim();
        await wait(1100);
      }
    }
    clearInterval(clock);
    if (my !== run) return;
    await wait(2600);
    if (auto && my === run) play((i + 1) % SCENES.length);
  }

  var pick = $('scenePick');
  pick.addEventListener('change', function () { auto = false; play(+pick.value); });
  $('sceneGo').addEventListener('click', function () { auto = false; play(+pick.value); });
  document.querySelectorAll('[data-scene]').forEach(function (a) {
    a.addEventListener('click', function () { auto = false; play(+a.dataset.scene); });
  });
  // Start when the phone is visible
  // /?call=es#demo (from the announcement bar) starts on the Spanish call
  var first = { es: 2, emergency: 1 }[new URLSearchParams(location.search).get('call')] || 0;
  if (first) auto = false;
  var started = false;
  var startDemo = function () { if (!started) { started = true; play(first); } };
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (es, o) { if (es[0].isIntersecting) { startDemo(); o.disconnect(); } }).observe($('demo'));
  } else startDemo();
  $('playDemo').addEventListener('click', function () { auto = true; play(scene); });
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
