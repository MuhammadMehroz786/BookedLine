// BookedLine UI primitives that CSS alone can't do.
// Select: a vanilla port of the shadcn/ui Select (Radix-style popover). Every native <select> in the app is
// upgraded automatically; the native element stays in the DOM (hidden) as the source of truth, so existing
// code that reads select.value, sets it, or listens for "change" keeps working unchanged.
(function () {
  'use strict';

  const CHEVRON = '<svg class="ui-sel-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
  let uid = 0;
  let open = null; // { sel, trigger, pop, items, active }

  function label(sel) {
    const o = sel.options[sel.selectedIndex];
    return o ? o.textContent : '';
  }

  function enhance(sel) {
    if (sel.dataset.ui || sel.multiple || sel.size > 1 || sel.closest('[data-native-select]')) return;
    sel.dataset.ui = '1';
    const id = 'ui-sel-' + ++uid;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'ui-sel';
    trigger.id = id + '-t';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', id + '-list');
    if (sel.getAttribute('aria-label')) trigger.setAttribute('aria-label', sel.getAttribute('aria-label'));
    if (sel.id) {
      const lab = document.querySelector('label[for="' + CSS.escape(sel.id) + '"]');
      if (lab) {
        lab.id = lab.id || id + '-l';
        trigger.setAttribute('aria-labelledby', lab.id + ' ' + trigger.id);
        lab.addEventListener('click', (e) => { e.preventDefault(); trigger.focus(); });
      }
    }
    // Keep inline sizing (e.g. style="width:220px") and layout classes such as "grow".
    if (sel.getAttribute('style')) trigger.setAttribute('style', sel.getAttribute('style'));
    if (sel.className) trigger.className += ' ' + sel.className;
    trigger.innerHTML = '<span class="ui-sel-val"></span>' + CHEVRON;
    sel.classList.add('ui-sel-native');
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');
    sel.after(trigger);
    sel._uiTrigger = trigger;
    sel._uiId = id;

    const sync = () => {
      trigger.querySelector('.ui-sel-val').textContent = label(sel);
      trigger.disabled = sel.disabled;
    };
    sel._uiSync = sync;
    sync();

    // Programmatic changes (select.value = x / selectedIndex) don't fire events, so wrap the setters.
    ['value', 'selectedIndex'].forEach((prop) => {
      const d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
      Object.defineProperty(sel, prop, {
        configurable: true,
        get() { return d.get.call(this); },
        set(v) { d.set.call(this, v); sync(); },
      });
    });
    sel.addEventListener('change', sync);
    new MutationObserver(sync).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });

    trigger.addEventListener('click', () => (open && open.sel === sel ? close() : show(sel)));
    trigger.addEventListener('keydown', (e) => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key) && !open) { e.preventDefault(); show(sel); }
    });
  }

  function show(sel) {
    close();
    const trigger = sel._uiTrigger;
    const pop = document.createElement('div');
    pop.className = 'ui-sel-pop';
    pop.id = sel._uiId + '-list';
    pop.setAttribute('role', 'listbox');
    pop.tabIndex = -1;
    const items = [...sel.options].map((o, i) => {
      const it = document.createElement('div');
      it.className = 'ui-sel-item';
      it.setAttribute('role', 'option');
      it.id = sel._uiId + '-o' + i;
      it.dataset.i = i;
      it.setAttribute('aria-selected', i === sel.selectedIndex ? 'true' : 'false');
      if (o.disabled) it.setAttribute('aria-disabled', 'true');
      it.innerHTML = '<span class="ui-sel-check">' + (i === sel.selectedIndex ? CHECK : '') + '</span>';
      it.append(document.createTextNode(o.textContent));
      it.addEventListener('pointermove', () => setActive(i));
      it.addEventListener('click', () => choose(i));
      pop.append(it);
      return it;
    });
    document.body.append(pop);
    open = { sel, trigger, pop, items, active: -1 };
    place();
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-activedescendant', '');
    requestAnimationFrame(() => pop.classList.add('in'));
    setActive(Math.max(0, sel.selectedIndex), true);
    pop.addEventListener('keydown', onKey);
    pop.focus({ preventScroll: true });
  }

  function place() {
    if (!open) return;
    const r = open.trigger.getBoundingClientRect();
    const pop = open.pop;
    pop.style.minWidth = r.width + 'px';
    const below = window.innerHeight - r.bottom - 8;
    const above = r.top - 8;
    const h = Math.min(pop.scrollHeight, 320);
    const up = below < Math.min(h, 200) && above > below;
    pop.style.maxHeight = Math.max(120, Math.min(320, up ? above : below)) + 'px';
    pop.style.left = Math.min(r.left, window.innerWidth - pop.offsetWidth - 8) + 'px';
    pop.style.top = (up ? r.top - Math.min(h, above) - 4 : r.bottom + 4) + 'px';
    pop.dataset.side = up ? 'top' : 'bottom';
  }

  function setActive(i, scroll) {
    if (!open) return;
    const it = open.items[i];
    if (!it || it.getAttribute('aria-disabled')) return;
    open.items.forEach((x) => x.classList.remove('active'));
    it.classList.add('active');
    open.active = i;
    open.trigger.setAttribute('aria-activedescendant', it.id);
    if (scroll) it.scrollIntoView({ block: 'nearest' });
  }

  function choose(i) {
    if (!open) return;
    const { sel, trigger } = open;
    if (sel.options[i]?.disabled) return;
    const changed = sel.selectedIndex !== i;
    sel.selectedIndex = i;
    close();
    trigger.focus();
    if (changed) {
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function onKey(e) {
    if (!open) return;
    const n = open.items.length;
    const step = (from, dir) => { let i = from; for (let k = 0; k < n; k++) { i = (i + dir + n) % n; if (!open.items[i].getAttribute('aria-disabled')) return i; } return from; };
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(step(open.active, 1), true); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(step(open.active, -1), true); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(step(-1, 1), true); }
    else if (e.key === 'End') { e.preventDefault(); setActive(step(n, -1), true); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(open.active); }
    else if (e.key === 'Escape') { e.preventDefault(); const t = open.trigger; close(); t.focus(); }
    else if (e.key === 'Tab') { close(); }
    else if (e.key.length === 1) {
      // type-ahead
      const q = e.key.toLowerCase();
      const start = open.active;
      for (let k = 1; k <= n; k++) {
        const i = (start + k) % n;
        if (open.items[i].textContent.trim().toLowerCase().startsWith(q)) { setActive(i, true); break; }
      }
    }
  }

  function close() {
    if (!open) return;
    const { pop, trigger } = open;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    open = null;
    pop.classList.remove('in');
    pop.classList.add('out');
    setTimeout(() => pop.remove(), 120);
  }

  document.addEventListener('pointerdown', (e) => {
    if (open && !open.pop.contains(e.target) && !open.trigger.contains(e.target)) close();
  });
  window.addEventListener('resize', () => close());
  window.addEventListener('scroll', (e) => { if (open && !open.pop.contains(e.target)) close(); }, true);

  function scan(root) {
    if (root.tagName === 'SELECT') enhance(root);
    else root.querySelectorAll && root.querySelectorAll('select').forEach(enhance);
  }
  function start() {
    scan(document);
    new MutationObserver((muts) => {
      for (const m of muts) m.addedNodes.forEach((n) => n.nodeType === 1 && scan(n));
      // A re-render can drop a trigger whose select survived (or vice versa); repair cheaply.
      document.querySelectorAll('select[data-ui]').forEach((s) => { if (!s._uiTrigger || !s._uiTrigger.isConnected) { delete s.dataset.ui; enhance(s); } });
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
