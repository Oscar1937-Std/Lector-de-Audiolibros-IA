'use strict';
/* Página de la computadora: muestra el PDF y resalta encima lo que lee el teléfono.
   Recibe del teléfono (LinkServer.java) los eventos «para» (párrafo), «word» (palabra dentro del párrafo) y «state». */
const $ = s => document.querySelector(s);
const ls = { get: k => { try { return localStorage.getItem('pc.' + k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem('pc.' + k, v); } catch (e) {} } };

// ---------------- PDF guardados en esta computadora (uno por libro) ----------------
const store = (mode, fn) => new Promise((res, rej) => {
  const r = indexedDB.open('lector-pc', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('pdf');
  r.onerror = () => rej(r.error);
  r.onsuccess = () => { const t = r.result.transaction('pdf', mode), q = fn(t.objectStore('pdf')); t.oncomplete = () => { r.result.close(); res(q.result); }; t.onerror = t.onabort = () => { r.result.close(); rej(t.error); }; };
});

const V = { doc: null, bookId: null, loadId: 0, pages: [], idx: null, zoom: +ls.get('zoom') || 1, follow: true, para: null, word: null, loc: null, hint: -1, drawn: '', misses: 0 };
let pdfjs;
async function lib() {
  if (!pdfjs) { pdfjs = await import('./lib/pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = new URL('./lib/pdf.worker.min.mjs', document.baseURI).href; }
  return pdfjs;
}
function fail(msg) { $('#err').textContent = msg || ''; $('#err').hidden = !msg; }
function note(msg) { $('#note').textContent = msg || ''; $('#note').hidden = !msg; }

// ---------------- Conexión con el teléfono ----------------
let es, retry;
function status(cls, text) { $('#status').className = cls; $('#status').textContent = text; }
async function connect(code, typed) {
  clearTimeout(retry);
  let st = 0;
  try { st = (await fetch('check?c=' + encodeURIComponent(code), { cache: 'no-store' })).status; } catch (e) {}
  if (st === 403 || st === 429) {
    $('#login').hidden = false; $('#panel').hidden = false; $('#pick').hidden = true; status('', 'Sin conexión');
    if (typed || st === 429) fail(st === 429 ? 'Demasiados intentos. Espera un minuto y vuelve a probar.' : 'Ese código no es el que muestra el teléfono.');
    $('#code').select(); return;
  }
  if (st !== 200) { status('', 'Buscando el teléfono…'); if (typed) fail('El teléfono no responde. Revisa que la app esté abierta y en la misma red WiFi.'); retry = setTimeout(() => connect(code), 3000); return; }
  fail(''); ls.set('code', code); $('#login').hidden = true;
  if (!V.doc) showPick();
  if (es) es.close();
  es = new EventSource('events?c=' + encodeURIComponent(code));
  let beat = Date.now(), playing = false;
  const show = () => status(playing ? 'play' : 'ok', playing ? 'Leyendo' : 'En pausa');
  es.onopen = () => { beat = Date.now(); show(); };
  const on = (n, f) => es.addEventListener(n, e => { beat = Date.now(); f(JSON.parse(e.data)); });
  on('ping', () => {}); on('state', d => { playing = d.playing; show(); }); on('para', onPara); on('word', d => { V.word = d; paint(); });
  const mine = es, again = () => { mine.close(); clearInterval(watch); if (es === mine) { status('', 'Buscando el teléfono…'); retry = setTimeout(() => connect(code), 1500); } };
  es.onerror = again;
  const watch = setInterval(() => { if (es !== mine) clearInterval(watch); else if (Date.now() - beat > 25000) again(); }, 5000);
}
$('#login').onsubmit = e => { e.preventDefault(); const c = $('#code').value.trim(); if (c) connect(c, true); };

async function onPara(p) {
  V.para = p; V.word = null; V.loc = null;
  if (p.id !== V.bookId) await openFor(p.id, p.title);
  else locate();
}
function showPick() {
  $('#panel').hidden = false; $('#pick').hidden = false;
  const p = V.para;
  $('#pick-title').textContent = p ? `Abre el PDF de «${p.title}»` : 'Abre un libro en el teléfono';
  $('#choose').hidden = !p;
  $('#pick-text').textContent = p ? 'Elige el PDF o arrástralo aquí. Se queda en esta computadora y la próxima vez se abre solo.' : 'Cuando abras un libro en la app, aquí podrás elegir su PDF.';
}
async function openFor(id, title) {
  V.bookId = id; closeDoc(); $('#title').textContent = title; document.title = title;
  let blob = null;
  try { blob = await store('readonly', s => s.get(id)); } catch (e) {}
  if (V.bookId !== id) return;
  if (blob) loadPdf(blob, false); else showPick();
}

// ---------------- Abrir el PDF ----------------
$('#choose').onclick = () => $('#file').click();
$('#change').onclick = () => $('#file').click();
$('#file').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) loadPdf(f, true); };
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('drag'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drag'); });
addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('drag'); const f = e.dataTransfer.files[0]; if (f && V.bookId) loadPdf(f, true); });

const seen = new IntersectionObserver(es => { for (const e of es) { const pg = V.pages[+e.target.dataset.p]; if (pg && pg.el === e.target) { pg.near = e.isIntersecting; pg.near ? render(pg) : release(pg); } } }, { rootMargin: '900px 0px' });

function closeDoc() {
  V.loadId++; seen.disconnect(); $('#pages').textContent = ''; V.pages = []; V.idx = null; V.loc = null; V.hint = -1; V.misses = 0;
  if (V.doc) V.doc.destroy(); V.doc = null;
  $('#zoom').hidden = $('#change').hidden = $('#back').hidden = true; $('#page').textContent = ''; note('');
}
async function loadPdf(blob, save) {
  const id = V.bookId; closeDoc(); fail('');
  const load = V.loadId, stale = () => load !== V.loadId;
  let doc;
  try { doc = await (await lib()).getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false }).promise; }
  catch (e) { if (!stale()) { showPick(); fail('No se pudo abrir ese archivo. ¿Es un PDF?'); } return; }
  if (stale()) { doc.destroy(); return; }
  V.doc = doc; V.follow = true;
  const first = (await doc.getPage(1)).getViewport({ scale: 1 }); if (stale()) return;
  for (let p = 0; p < doc.numPages; p++) {
    const el = document.createElement('div'); el.className = 'pg'; el.dataset.p = p;
    const pg = { p, el, w: first.width, h: first.height, geo: null, job: null }; V.pages.push(pg); size(pg);
    $('#pages').append(el); seen.observe(el);
  }
  $('#panel').hidden = true; $('#zoom').hidden = $('#change').hidden = false; pageLabel();
  // leer el texto de todo el libro, varias páginas a la vez
  const strs = new Array(doc.numPages); let next = 0, done = 0;
  const work = async () => {
    while (next < doc.numPages && !stale()) {
      const p = next++;
      try {
        const page = await doc.getPage(p + 1), vp = page.getViewport({ scale: 1 }), pg = V.pages[p];
        if (stale()) return;
        if (vp.width !== pg.w || vp.height !== pg.h) { pg.w = vp.width; pg.h = vp.height; size(pg); if (pg.canvas) { release(pg); render(pg); } }
        strs[p] = (await page.getTextContent()).items.filter(i => i.str !== undefined).map(i => i.str);
      } catch (e) { strs[p] = strs[p] || []; }
      if (!stale() && ++done % 10 === 0) note(`Preparando el PDF: ${done} de ${doc.numPages} páginas`);
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  if (stale()) return;
  V.idx = Align.buildIndex(strs); note('');
  if (V.idx.S.length < 20 * doc.numPages) { note('Este PDF parece escaneado: no tiene texto, así que no se puede resaltar.'); return; }
  if (save) store('readwrite', s => s.put(blob, id)).catch(() => note('El PDF funciona, pero no cupo guardarlo: habrá que elegirlo otra vez al recargar.'));
  locate();
}

// ---------------- Dibujar páginas ----------------
const fit = pg => Math.min(1.9, Math.max(0.6, (document.documentElement.clientWidth - 48) / pg.w)) * 0.82 * V.zoom;
function size(pg) { const s = fit(pg); pg.el.style.width = pg.w * s + 'px'; pg.el.style.height = pg.h * s + 'px'; pg.el.style.setProperty('--scale-factor', s); }
async function render(pg) {
  if (pg.canvas || pg.job) return;
  const job = pg.job = {}, doc = V.doc;
  try {
    const page = await doc.getPage(pg.p + 1); if (pg.job !== job) return;
    let scale = fit(pg) * (devicePixelRatio || 1); scale = Math.min(scale, Math.sqrt(16e6 / (pg.w * pg.h)));
    const vp = page.getViewport({ scale }), c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    job.task = page.render({ canvasContext: c.getContext('2d'), viewport: vp }); await job.task.promise;
    if (pg.job !== job) return;
    if (pg.old) { pg.old.remove(); pg.old = null; }
    pg.el.prepend(c); pg.canvas = c;
    addText(pg).catch(e => console.warn('texto', e));
  } catch (e) { if (e && e.name !== 'RenderingCancelledException') console.warn('página', pg.p + 1, e); }
  finally { if (pg.job === job) pg.job = null; }
}
function release(pg, keep) {
  if (!keep && pg.text) { pg.text.remove(); pg.text = null; }
  if (pg.job) { const t = pg.job.task; pg.job = null; if (t) t.cancel(); }
  if (pg.old) { pg.old.remove(); pg.old = null; }
  if (pg.canvas) { if (keep) pg.old = pg.canvas; else pg.canvas.remove(); pg.canvas = null; }
}
function relayout() {
  // conserva a la vista el mismo punto del libro al cambiar el tamaño
  const mid = innerHeight / 2, pg = V.pages.find(p => p.el.getBoundingClientRect().bottom > mid) || V.pages[0]; if (!pg) return;
  const r = pg.el.getBoundingClientRect(), k = (mid - r.top) / r.height;
  for (const p of V.pages) { size(p); release(p, true); }
  const n = pg.el.getBoundingClientRect(); auto(() => scrollBy(0, n.top + k * n.height - mid));
  for (const p of V.pages) if (p.near) render(p);
}
function setZoom(z) { V.zoom = Math.round(Math.max(0.5, Math.min(3, z)) * 100) / 100; ls.set('zoom', V.zoom); relayout(); }
$('#zin').onclick = () => setZoom(V.zoom * 1.12); $('#zout').onclick = () => setZoom(V.zoom / 1.12);
let rs, lastW = innerWidth; addEventListener('resize', () => { if (innerWidth === lastW) return; lastW = innerWidth; clearTimeout(rs); rs = setTimeout(relayout, 150); });

// ---------------- Seleccionar y copiar texto ----------------
async function addText(pg) {
  if (pg.text) return;
  const box = pg.text = document.createElement('div'); box.className = 'txt';
  const geo = await geometry(pg), layer = new pdfjs.TextLayer({ textContentSource: geo.tc, container: box, viewport: geo.vp });
  await layer.render(); if (pg.text !== box) return;
  layer.textDivs.forEach((d, i) => { d._it = geo.items[i]; });
  box._geo = geo;
  const eoc = document.createElement('div'); eoc.className = 'eoc'; box.append(eoc);
  pg.el.append(box);
}
// Mientras se arrastra, «eoc» tapa los huecos entre líneas junto al punto de la selección:
// sin esto el navegador selecciona de golpe hasta el final de la página.
let dragging = false, lastRange = null;
addEventListener('pointerdown', e => { const t = e.target.closest && e.target.closest('.txt'); if (t && e.button === 0) { dragging = true; t.classList.add('sel'); } });
function endDrag() { dragging = false; lastRange = null; document.querySelectorAll('.txt.sel').forEach(t => { t.classList.remove('sel'); const e = t.querySelector('.eoc'); if (e) { t.append(e); e.style.cssText = ''; } }); }
addEventListener('pointerup', endDrag); addEventListener('pointercancel', endDrag); addEventListener('blur', endDrag);
document.addEventListener('selectionchange', () => {
  const sel = getSelection(); if (!dragging || !sel.rangeCount || sel.isCollapsed) return;
  const r = sel.getRangeAt(0);
  free(); // si la página se moviera sola a media selección, se perdería el sitio
  document.querySelectorAll('.txt').forEach(t => t.classList.toggle('sel', r.intersectsNode(t)));
  const start = lastRange && r.compareBoundaryPoints(Range.END_TO_END, lastRange) === 0 && r.compareBoundaryPoints(Range.START_TO_START, lastRange) !== 0;
  let at = start ? r.startContainer : r.endContainer; if (at.nodeType === 3) at = at.parentNode;
  if (!start && r.endOffset === 0) { while (at && !at.previousSibling && !at.classList.contains('txt')) at = at.parentNode; at = at && at.previousSibling || at; }
  const box = at && at.nodeType === 1 && at.parentElement && at.parentElement.closest('.txt'), e = box && box.querySelector('.eoc');
  if (e && at !== e && at.parentNode === e.parentNode) { e.style.width = box.clientWidth + 'px'; e.style.height = box.clientHeight + 'px'; box.insertBefore(e, start ? at : at.nextSibling); }
  lastRange = r.cloneRange();
});
document.addEventListener('copy', e => {
  const sel = getSelection(); if (!sel.rangeCount || sel.isCollapsed || !e.clipboardData) return;
  const r = sel.getRangeAt(0), pages = [];
  for (const box of document.querySelectorAll('.txt')) {
    if (!box._geo || !r.intersectsNode(box)) continue;
    const parts = [];
    for (const d of box.querySelectorAll('span')) {
      const it = d._it, n = d.firstChild; if (!it || !n || !r.intersectsNode(n)) continue;
      const a = r.startContainer === n ? r.startOffset : 0, z = r.endContainer === n ? r.endOffset : n.length;
      if (z > a) parts.push({ it, a, z, adv: advances(box._geo, it), mono: box._geo.mono[it.fontName] });
    }
    if (parts.length) pages.push(Copy.layout(parts, box._geo.items, box._geo.mono));
  }
  if (!pages.length) return;
  e.clipboardData.setData('text/plain', Copy.text(pages)); e.preventDefault();
});

// ---------------- Dónde está cada letra en la página ----------------
/* pdf.js da la caja de cada trozo de texto, pero no la de cada letra. El ancho real de cada letra
   sale de las órdenes de dibujo; lo que sobra en líneas justificadas se reparte entre los espacios. */
async function geometry(pg) {
  if (pg.geo) return pg.geo;
  return pg.geo = (async () => {
    const page = await V.doc.getPage(pg.p + 1), vp = page.getViewport({ scale: 1 });
    const [tc, ops] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
    const fonts = {}; let font = {};
    ops.fnArray.forEach((fn, i) => {
      if (fn === pdfjs.OPS.setFont) font = fonts[ops.argsArray[i][0]] = fonts[ops.argsArray[i][0]] || {};
      else if (fn === pdfjs.OPS.showText) for (const g of ops.argsArray[i][0]) if (g && g.unicode) font[g.unicode] = g.width;
    });
    const mono = {};
    for (const n in tc.styles) {
      let name = ''; try { name = (page.commonObjs.get(n) || {}).name || ''; } catch (e) {}
      mono[n] = tc.styles[n].fontFamily === 'monospace' || /mono|courier|consol|menlo|typewriter|inconsolata|sourcecode/i.test(name);
    }
    return { vp, tc, items: tc.items.filter(i => i.str !== undefined), fonts, mono };
  })();
}
function advances(geo, it) {
  if (it.adv) return it.adv;
  const f = geo.fonts[it.fontName] || {}, w = []; let sum = 0, spaces = 0;
  const size = Math.hypot(it.transform[0], it.transform[1]) || 1;
  for (let i = 0; i < it.str.length; i++) {
    const c = it.str[i], v = (f[c] === undefined ? (c === ' ' ? 250 : 500) : f[c]) * size / 1000;
    w.push(v); sum += v; if (c === ' ') spaces++;
  }
  const extra = it.width - sum, useSpaces = spaces && extra / spaces > -0.2 * size && extra / spaces < 1.5 * size;
  const k = useSpaces || !sum ? 1 : it.width / sum, adv = [0]; let x = 0;
  for (let i = 0; i < w.length; i++) { x += w[i] * k + (useSpaces && it.str[i] === ' ' ? extra / spaces : 0); adv.push(x); }
  return it.adv = adv;
}
// tramos de S → por cada texto del PDF, desde qué letra hasta cuál
function spans(ranges) {
  const { item, off, items } = V.idx, out = new Map();
  for (const [s, e] of ranges) for (let i = s; i < e; i++) {
    const r = out.get(item[i]); if (!r) out.set(item[i], { p: items[item[i]].p, i: items[item[i]].i, a: off[i], z: off[i] + 1 });
    else { r.a = Math.min(r.a, off[i]); r.z = Math.max(r.z, off[i] + 1); }
  }
  return [...out.values()];
}
async function boxes(ranges, punct) {
  const out = [];
  for (const sp of spans(ranges)) {
    const pg = V.pages[sp.p], geo = await geometry(pg), it = geo.items[sp.i]; if (!it) continue;
    let z = sp.z; if (punct) while (z < it.str.length && /[^\s\p{L}\p{N}]/u.test(it.str[z])) z++;
    const adv = advances(geo, it), [a, b, c, d, e, f] = it.transform, w = Math.hypot(a, b) || 1, h = Math.hypot(c, d) || 1;
    const at = (x, y) => geo.vp.convertToViewportPoint(e + a / w * x + c / h * y, f + b / w * x + d / h * y);
    const pts = [at(adv[sp.a], -0.24 * h), at(adv[z], -0.24 * h), at(adv[sp.a], 0.86 * h), at(adv[z], 0.86 * h)];
    const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
    out.push({ pg, x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) });
  }
  return out;
}
function draw(cls, list) {
  document.querySelectorAll('.hl.' + cls).forEach(e => e.remove());
  // une los trozos contiguos de una misma línea para que el color no se superponga
  const m = [];
  for (const b of list) { const l = m[m.length - 1]; if (l && l.pg === b.pg && Math.abs(l.y - b.y) < b.h * 0.35 && Math.abs(l.h - b.h) < b.h * 0.35 && b.x >= l.x && b.x - (l.x + l.w) < b.h) { const y = Math.min(l.y, b.y); l.h = Math.max(l.y + l.h, b.y + b.h) - y; l.y = y; l.w = Math.max(l.w, b.x + b.w - l.x); } else m.push({ ...b }); }
  for (const b of m) {
    const e = document.createElement('div'); e.className = 'hl ' + cls; const pad = cls === 'word' ? 1.2 : 0;
    e.style.cssText = `left:${100 * (b.x - pad) / b.pg.w}%;top:${100 * b.y / b.pg.h}%;width:${100 * (b.w + 2 * pad) / b.pg.w}%;height:${100 * b.h / b.pg.h}%`;
    b.pg.el.append(e);
  }
  return m;
}

// ---------------- Seguir la lectura ----------------
function locate() {
  if (!V.idx || !V.para) return;
  V.drawn = '';
  V.loc = Align.locate(V.idx, V.para, V.hint);
  if (!V.loc) {
    // un aviso suelto como «Note» suele ser un dibujo en el PDF: sólo se avisa si se repite
    if (++V.misses >= 4) note('No encuentro en el PDF lo que se está leyendo. ¿Es el mismo libro y la misma edición?');
    return;
  }
  if (V.misses >= 4) note(''); V.misses = 0; V.hint = V.loc.end;
  paint();
}
const ranges = (a, z) => { // palabras a..z como tramos continuos, sin tragarse lo que haya intercalado
  const out = [];
  for (let i = a; i < z; i++) { const w = V.loc.words[i]; if (w.s < 0) continue; const l = out[out.length - 1]; if (l && w.s - l[1] <= 3) l[1] = w.e; else out.push([w.s, w.e]); }
  return out;
};
let painting = false, again = false;
async function paint() {
  if (painting) { again = true; return; }
  painting = true;
  try { do { again = false; await paintOnce(); } while (again); } catch (e) { console.warn(e); } finally { painting = false; }
}
async function paintOnce() {
  const { loc, para, word } = V; if (!loc) return;
  const n = loc.words.length, live = word && !para.notice, stale = () => V.loc !== loc;
  let k = -1, s0 = 0, s1 = 0;
  if (live) {
    k = Align.wordAt(loc, word.s);
    const q = para.q && para.q.length ? para.q : [0]; let j = 0; while (j + 1 < q.length && q[j + 1] <= word.s) j++;
    s0 = loc.words.findIndex(w => w.a >= q[j]); s1 = j + 1 < q.length ? loc.words.findIndex(w => w.a >= q[j + 1]) : n; if (s1 < 0) s1 = n;
  }
  const sig = live ? 's' + s0 : para.notice ? 'c' : 'p';
  let target = null;
  if (sig !== V.drawn) {
    // con palabra: se marca su frase; sin palabra (la voz no informa): el párrafo entero
    const b = await boxes(live ? ranges(s0, s1) : ranges(0, n), true); if (stale()) return;
    for (const c of ['para', 'sent', 'code', 'word']) document.querySelectorAll('.hl.' + c).forEach(e => e.remove());
    const m = draw(live ? 'sent' : para.notice ? 'code' : 'para', b); target = m[0]; V.drawn = sig;
  }
  if (live && k >= 0 && loc.words[k].s >= 0) {
    const b = await boxes([[loc.words[k].s, loc.words[k].e]]); if (stale()) return;
    const m = draw('word', b); if (m[0]) target = m[0];
  }
  if (target) { V.target = target; if (V.follow) reveal(); }
}
let autoUntil = 0;
const auto = fn => { autoUntil = Date.now() + 900; fn(); };
function reveal(force) {
  const t = V.target; if (!t || !t.pg.el.isConnected) return;
  const r = t.pg.el.getBoundingClientRect(), y = r.top + r.height * t.y / t.pg.h, x = r.left + r.width * t.x / t.pg.w;
  if (!force && y > 90 && y < innerHeight * 0.72 && x > 0 && x < innerWidth - 40) return;
  const dy = y - innerHeight * 0.3, far = Math.abs(dy) > innerHeight * 1.5 || matchMedia('(prefers-reduced-motion:reduce)').matches;
  auto(() => scrollBy({ top: dy, left: x < 0 || x > innerWidth - 40 ? x - 80 : 0, behavior: far ? 'instant' : 'smooth' }));
}
// si la persona se desplaza por su cuenta, se deja de seguir hasta que lo pida
function free() { if (V.follow && V.doc && V.target) { V.follow = false; $('#back').hidden = false; } }
addEventListener('wheel', e => { if (!e.ctrlKey) free(); }, { passive: true });
addEventListener('touchmove', free, { passive: true });
addEventListener('keydown', e => { if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(e.key) && !/INPUT|BUTTON/.test(e.target.tagName)) free(); });
$('#back').onclick = () => { V.follow = true; $('#back').hidden = true; reveal(true); };
function pageLabel() { const pg = V.pages.find(p => p.el.getBoundingClientRect().bottom > innerHeight * 0.4); $('#page').textContent = pg ? `Página ${pg.p + 1} de ${V.pages.length}` : ''; }
let lbl; addEventListener('scroll', () => { if (Date.now() > autoUntil) { const t = V.target; if (V.follow && t && t.pg.el.isConnected) { const r = t.pg.el.getBoundingClientRect(), y = r.top + r.height * t.y / t.pg.h; if (y < 0 || y > innerHeight) free(); } } clearTimeout(lbl); lbl = setTimeout(pageLabel, 80); }, { passive: true });

if (ls.get('code')) connect(ls.get('code')); else $('#code').focus();
