/* Home screen app shell: unlocks the encrypted bundle, then runs the dashboard
   with a small stand-in for the Claude dashboard runtime (dash.*). Nothing personal lives in this file. */
(function () {
  'use strict';
  const root = document.getElementById('app');
  const DBNAME = 'pmapp', STORE = 'keys';

  // ---------- key storage (IndexedDB keeps a non-extractable CryptoKey) ----------
  function idb() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DBNAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  }
  async function keyGet() { try { const db = await idb(); return await new Promise((res) => { const q = db.transaction(STORE).objectStore(STORE).get('k'); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }); } catch (e) { return null; } }
  async function keyPut(k) { try { const db = await idb(); await new Promise((res) => { const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).put(k, 'k'); t.oncomplete = res; t.onerror = res; }); } catch (e) { /* not remembered */ } }
  async function keyDel() { try { const db = await idb(); await new Promise((res) => { const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).delete('k'); t.oncomplete = res; t.onerror = res; }); } catch (e) { /* ignore */ } }

  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  async function derive(pass, cfg) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64(cfg.salt), iterations: cfg.iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  }
  async function open(key, buf) {
    const iv = buf.slice(0, 12), ct = buf.slice(12);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    const ds = new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip')));
    return JSON.parse(await ds.text());
  }
  async function fetchBoth() {
    const [c, v] = await Promise.all([fetch('config.json', { cache: 'no-cache' }), fetch('vault.bin', { cache: 'no-cache' })]);
    if (!c.ok || !v.ok) throw new Error('Could not load the app files.');
    return { cfg: await c.json(), buf: new Uint8Array(await v.arrayBuffer()) };
  }

  // ---------- unlock screen ----------
  function lockScreen(files, msg) {
    document.body.className = '';
    root.replaceChildren();
    const wrap = document.createElement('div'); wrap.className = 'lock';
    wrap.innerHTML = '<div class="lock-card"><img src="icon-180.png" alt=""><h1>Money</h1><p>Type your passphrase to open it.</p>' +
      '<form autocomplete="on"><input type="text" name="username" value="money" autocomplete="username" hidden>' +
      '<input type="password" name="password" autocomplete="current-password" placeholder="Passphrase" aria-label="Passphrase" required>' +
      '<label><input type="checkbox" checked> Remember on this phone</label><button type="submit">Open</button></form><p class="lock-err" hidden></p></div>';
    root.appendChild(wrap);
    const form = wrap.querySelector('form'), input = form.querySelector('input[type=password]'), btn = form.querySelector('button'), err = wrap.querySelector('.lock-err');
    const remember = form.querySelector('input[type=checkbox]');
    if (msg) { err.textContent = msg; err.hidden = false; }
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); btn.disabled = true; btn.textContent = 'Opening…'; err.hidden = true;
      try {
        const key = await derive(input.value, files.cfg);
        const bundle = await open(key, files.buf);
        if (remember.checked) await keyPut(key);
        start(bundle, files.cfg);
      } catch (e) {
        btn.disabled = false; btn.textContent = 'Open';
        err.textContent = 'That passphrase did not work. Please try again.'; err.hidden = false; input.select();
      }
    });
    setTimeout(() => input.focus(), 50);
  }

  async function boot() {
    let files;
    try { files = await fetchBoth(); } catch (e) {
      root.innerHTML = '<div class="boot">Could not load. Check your internet and open the app again.</div>'; return;
    }
    const key = await keyGet();
    if (key) {
      try { start(await open(key, files.buf), files.cfg); return; }
      catch (e) { await keyDel(); return lockScreen(files, 'The passphrase changed. Please type the new one.'); }
    }
    lockScreen(files);
  }

  // ---------- the dashboard runtime stand-in ----------
  function start(bundle, cfg) {
    const look = bundle.look || {};
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const sources = bundle.data || {};
    const calcs = {}, draws = {}, onDataFns = [];
    let params = {};
    try { params = JSON.parse(localStorage.getItem('pmapp.params') || '{}'); } catch (e) { params = {}; }
    let version = 1; let cache = {};
    const drawn = new WeakMap(), mounted = new WeakMap();

    function colors() { return ((dark.matches ? look.dark : look.light) || {}).charts || ['#5468ff', '#e8863a', '#13a285', '#8a5cf6', '#2a9dd6', '#c9952b', '#d45d79', '#7a8b99']; }
    function bump() { version++; cache = {}; schedule(); }
    let queued = false;
    function schedule() { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; render(); }); }

    function data(id) {
      if (Object.prototype.hasOwnProperty.call(sources, id)) {
        const rows = sources[id];
        return { status: 'ok', data: rows, columns: Array.isArray(rows) && rows[0] ? Object.keys(rows[0]) : [], message: '', refreshing: false, truncated: false, meta: null };
      }
      const c = calcs[id];
      if (!c) return { status: 'missing', data: [], message: 'Unknown source ' + id };
      if (!cache[id]) {
        if (cache['__busy_' + id]) return { status: 'error', data: null, message: 'Loop' };
        cache['__busy_' + id] = true;
        try {
          const ins = (c.inputs || []).map((i) => { const d = data(i); if (d.status !== 'ok') throw new Error('Input ' + i + ' ' + d.status); return d.data; });
          const out = c.fn(...ins);
          cache[id] = { status: 'ok', data: out, columns: Array.isArray(out) && out[0] && typeof out[0] === 'object' ? Object.keys(out[0]) : [], message: '', refreshing: false, truncated: false, meta: null };
        } catch (e) {
          console.error('calc', id, e);
          cache[id] = { status: 'error', data: null, message: String(e && e.message || e) };
        }
        delete cache['__busy_' + id];
      }
      return cache[id];
    }

    function visible(el) { return el.isConnected && !el.closest('[hidden]'); }
    function runDraw(name, el) {
      const d = draws[name]; if (!d) return;
      try {
        if (typeof d === 'function') d(el);
        else {
          let m = mounted.get(el);
          if (!m) { el.replaceChildren(); m = { made: d.mount ? d.mount(el) : undefined }; mounted.set(el, m); }
          if (d.update) d.update(el, m.made);
        }
      } catch (e) { console.error('draw', name, e); mounted.delete(el); }
      drawn.set(el, version);
    }
    function render(onlyNew) {
      if (!onlyNew) onDataFns.forEach((f) => { try { f(); } catch (e) { console.error('onData', e); } });
      const els = page.querySelectorAll('[data-draw]');
      els.forEach((el) => {
        const name = el.getAttribute('data-draw');
        if (!draws[name] || !visible(el)) return;
        if (el.parentElement && el.parentElement.closest('[data-draw]')) return; // a drawing inside another is never called
        if (drawn.get(el) === version) return;
        runDraw(name, el);
      });
    }

    const dash = {
      params: () => ({ ...params }),
      setParams(o) {
        let changed = false;
        Object.entries(o || {}).forEach(([k, v]) => {
          if (v === null || v === undefined) { if (k in params) { delete params[k]; changed = true; } }
          else if (params[k] !== v) { params[k] = v; changed = true; }
        });
        if (changed) { try { localStorage.setItem('pmapp.params', JSON.stringify(params)); } catch (e) { /* ignore */ } bump(); }
      },
      resetParams() { params = {}; bump(); },
      calc(id, def) { calcs[id] = def; },
      loader() {},
      data,
      onData(fn) { onDataFns.push(fn); },
      draw(name, fn) {
        if (fn) { draws[name] = fn; return; }
        page.querySelectorAll('[data-draw="' + name + '"]').forEach((el) => { if (visible(el)) runDraw(name, el); });
      },
      refresh() {},
      setLink(name) { try { history.replaceState(null, '', '#' + name); } catch (e) { /* ignore */ } },
      get colors() { return colors(); },
    };
    window.dash = dash;
    window.claude = { use: async (name) => { throw new Error('Changes are made in the Claude version.'); } };

    // mount the page
    document.body.className = 'pmapp';
    root.replaceChildren();
    const style = document.createElement('style'); style.textContent = bundle.css || ''; document.head.appendChild(style);
    const page = document.createElement('div'); page.id = 'dash-root';
    const tpl = document.createElement('template'); tpl.innerHTML = bundle.html || '';
    tpl.content.querySelectorAll('script,link[rel=stylesheet],meta,iframe,object,base').forEach((n) => n.remove());
    page.appendChild(tpl.content);
    root.appendChild(page);
    if (bundle.title) document.title = bundle.title;

    // footer
    const foot = document.createElement('footer'); foot.className = 'app-foot';
    const when = bundle.built ? new Date(bundle.built) : null;
    const p1 = document.createElement('p'); p1.textContent = 'Data as of ' + (bundle.dataTo || '—') + '. App updated ' + (when ? when.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—') + '.';
    const p2 = document.createElement('p'); p2.textContent = 'To add a Westfund claim or move a place to another section, use the Claude version.';
    const upd = document.createElement('button'); upd.type = 'button'; upd.textContent = 'Check for update';
    upd.addEventListener('click', async () => {
      upd.textContent = 'Checking…';
      try {
        const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration(); if (reg) await reg.update();
        const c = await (await fetch('config.json', { cache: 'no-store' })).json();
        if (c.build !== cfg.build) location.reload(); else { upd.textContent = 'You have the latest'; setTimeout(() => { upd.textContent = 'Check for update'; }, 2500); }
      } catch (e) { upd.textContent = 'No internet right now'; setTimeout(() => { upd.textContent = 'Check for update'; }, 2500); }
    });
    const lock = document.createElement('button'); lock.type = 'button'; lock.textContent = 'Lock';
    lock.addEventListener('click', async () => { await keyDel(); location.reload(); });
    foot.append(p1, p2, upd, lock);
    root.appendChild(foot);

    // run the page scripts, each in its own scope, like the dashboard does
    (bundle.scripts || []).forEach((s) => {
      try { new Function(s.code)(); } catch (e) { console.error('script', s.name, e); }
    });

    render();
    // a section that comes out of hidden draws then
    new MutationObserver(() => requestAnimationFrame(() => render(true))).observe(page, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
    let lastW = page.clientWidth;
    new ResizeObserver(() => { const w = page.clientWidth; if (Math.abs(w - lastW) > 1) { lastW = w; bump(); } }).observe(page);
    dark.addEventListener && dark.addEventListener('change', bump);
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  boot();
})();
