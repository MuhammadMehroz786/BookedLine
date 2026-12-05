// Site v4 motion helpers. Everything is event- or timer-driven (no scroll listeners, no per-frame loops
// while idle); scroll-linked polish lives in CSS view timelines in site.css.
(function () {
  'use strict';
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var $ = function (id) { return document.getElementById(id); };
  var fmt = function (n, sep) { n = Math.round(n); return sep ? n.toLocaleString('en-US') : String(n); };

  // Run fn the first time el scrolls into view.
  function seen(el, fn, margin) {
    if (!el) return;
    if (!('IntersectionObserver' in window)) return fn();
    var io = new IntersectionObserver(function (es) { if (es[0].isIntersecting) { io.disconnect(); fn(); } }, { rootMargin: margin || '0px 0px -2% 0px' });
    io.observe(el);
  }

  // Count a number up to its value with an ease-out curve.
  function countTo(el, to, ms) {
    var sep = el.dataset.sep === '1';
    if (reduce) { el.textContent = fmt(to, sep); return; }
    var from = Number(String(el.textContent).replace(/[^0-9.-]/g, '')) || 0, t0 = null;
    if (el._raf) cancelAnimationFrame(el._raf);
    function step(t) {
      if (t0 === null) t0 = t;
      var p = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - p, 4);
      el.textContent = fmt(p < 1 ? from + (to - from) * e : to, sep);
      if (p < 1) el._raf = requestAnimationFrame(step);
    }
    el._raf = requestAnimationFrame(step);
  }
  document.querySelectorAll('[data-count]').forEach(function (el) {
    var to = Number(el.dataset.count);
    if (reduce) { el.textContent = fmt(to, el.dataset.sep === '1'); return; }
    // Leave the HTML value in place until the count starts, so a full-page capture
    // (and no-JS) still shows the example number. The run always finishes on `to`.
    seen(el, function () { el.textContent = '0'; countTo(el, to, 1600); });
  });

  // Rotating widget panel: three slides, each with a progress segment that fills while it is showing.
  var rot = $('xRot');
  if (rot) (function () {
    var slides = rot.querySelectorAll('.x-slide'), segs = rot.querySelectorAll('.x-prog i'), title = $('xRotTitle');
    var i = 0, timer = null, DUR = 4200;
    function show(n) {
      i = n;
      slides.forEach(function (s, k) { s.classList.toggle('on', k === n); });
      segs.forEach(function (s, k) { s.classList.remove('on'); s.classList.toggle('done', k < n); });
      void rot.offsetWidth; // restart the fill animation
      segs[n].classList.add('on');
      title.textContent = slides[n].dataset.title;
      clearTimeout(timer);
      if (!reduce) timer = setTimeout(function () { show((i + 1) % slides.length); }, DUR);
    }
    rot.style.setProperty('--dur', DUR + 'ms');
    segs.forEach(function (s, k) { s.style.cursor = 'pointer'; s.addEventListener('click', function () { show(k); }); });
    seen(rot, function () { show(0); });
  })();

  // Results range pills: numbers count to the new range and the line redraws.
  var range = $('xRange');
  if (range) (function () {
    var LINES = ['M6 150 70 96 132 124 196 70 294 22', 'M6 128 70 140 132 84 196 104 294 40', 'M6 160 70 118 132 92 196 58 294 30'];
    var btns = range.querySelectorAll('button'), line = $('xLine'), i = 0, timer = null;
    function pick(n, user) {
      i = n;
      btns.forEach(function (b, k) { b.classList.toggle('on', k === n); b.setAttribute('aria-selected', k === n ? 'true' : 'false'); });
      countTo($('xA'), Number(btns[n].dataset.a), 1100);
      countTo($('xB'), Number(btns[n].dataset.b), 1100);
      line.setAttribute('d', LINES[n]);
      line.style.d = 'path("' + LINES[n] + '")';
      clearTimeout(timer);
      if (!reduce && !user) timer = setTimeout(function () { pick((i + 1) % btns.length); }, 3600);
    }
    btns.forEach(function (b, k) { b.setAttribute('role', 'tab'); b.addEventListener('click', function () { pick(k, true); }); });
    seen(range, function () { if (!reduce) timer = setTimeout(function () { pick(1); }, 3600); });
  })();

  // "Works with [Jobber]": the chip cycles through the integrations.
  var word = $('xWord');
  if (word && !reduce) (function () {
    var WORDS = ['Jobber', 'Twilio', 'GoHighLevel'], i = 0;
    setInterval(function () {
      if (document.hidden) return;
      var cur = word.querySelector('span:not(.out)'), next = document.createElement('span');
      i = (i + 1) % WORDS.length;
      next.textContent = WORDS[i]; next.className = 'pre';
      word.appendChild(next);
      requestAnimationFrame(function () { requestAnimationFrame(function () { next.className = ''; cur.className = 'out'; }); });
      setTimeout(function () { cur.remove(); }, 900);
    }, 2400);
  })();

  // Statement: split into words and light them up in order once it is on screen.
  var say = $('xSay');
  if (say) (function () {
    var words = [];
    [].slice.call(say.childNodes).forEach(function (node) {
      if (node.nodeType === 3) {
        var frag = document.createDocumentFragment();
        node.textContent.split(/(\s+)/).forEach(function (part) {
          if (!part.trim()) { frag.appendChild(document.createTextNode(part)); return; }
          var s = document.createElement('span'); s.className = 'w'; s.textContent = part; frag.appendChild(s); words.push(s);
        });
        say.replaceChild(frag, node);
      } else if (node.nodeType === 1) { node.classList.add('w'); words.push(node); }
    });
    seen(say, function () {
      words.forEach(function (w, k) { setTimeout(function () { w.classList.add('in'); }, reduce ? 0 : k * 70); });
    }, '0px 0px -25% 0px');
  })();
})();
