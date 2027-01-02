'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------------- Almacenamiento ----------------
const DB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('lector-voz', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('files'); r.result.createObjectStore('books'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode); const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req ? req.result : undefined); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  return { get: (s, k) => tx(s, 'readonly', o => o.get(k)), put: (s, k, v) => tx(s, 'readwrite', o => o.put(v, k)), del: (s, k) => tx(s, 'readwrite', o => o.delete(k)) };
})();

const LS = {
  get: (k, d) => { try { const v = localStorage.getItem('lv.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set: (k, v) => localStorage.setItem('lv.' + k, JSON.stringify(v)),
};

const DEFAULT_RULES = [
  { id: 'code', on: true, name: 'Bloques de código', type: 'kind', value: 'code', action: 'notice', text: 'See code snippet in book' },
  { id: 'table', on: true, name: 'Tablas', type: 'kind', value: 'table', action: 'notice', text: 'See table in book' },
  { id: 'math', on: true, name: 'Ecuaciones', type: 'kind', value: 'math', action: 'notice', text: 'See equation in book' },
  { id: 'hdr', on: true, name: 'Encabezados y números de página (PDF)', type: 'kind', value: 'hdr', action: 'skip', text: '' },
  { id: 'index', on: true, name: 'Índice alfabético del final (EPUB)', type: 'marker', value: 'data-type=index', action: 'skip', text: '' },
  { id: 'url', on: true, name: 'Quitar direcciones web', type: 'regex', value: 'https?://\\S+', action: 'replace', text: '' },
  { id: 'footnotes', on: false, name: 'Notas al pie (EPUB)', type: 'marker', value: 'data-type=footnote', action: 'skip', text: '' },
  { id: 'notes', on: false, name: 'Recuadros de nota/consejo (EPUB)', type: 'marker', value: 'data-type=note', action: 'notice', text: 'See note in book' },
];
const NATIVE = !!window.AndroidTTS; // dentro de la app Android (APK)
const settings = Object.assign({
  mode: 'audiolibro', engine: NATIVE ? 'nativo' : 'ia', nativeVoices: { en: '', es: '' }, iaVoices: { en: 'en_US-lessac-medium', es: 'es_MX-claude-high' }, rate: 1, pitch: 1, voices: {}, noticeVoice: '', noticeLang: 'es', keepAlive: true, wakeLock: false, follow: true,
  rules: DEFAULT_RULES,
}, LS.get('settings', {}));
const saveSettings = () => LS.set('settings', settings);
// los avisos se leen con la voz del libro (inglés): se traducen los textos por defecto anteriores
{ const tr = { 'Ver fragmento de código en libro': 'See code snippet in book', 'Ver tabla en libro': 'See table in book', 'Ver nota en libro': 'See note in book' };
  let ch = false; for (const r of settings.rules) if (tr[r.text]) { r.text = tr[r.text]; ch = true; }
  // reglas nuevas que no existían cuando se guardaron los ajustes
  for (const [i, d] of DEFAULT_RULES.entries()) if ((d.id === 'math' || d.id === 'footnotes') && !settings.rules.some(r => r.id === d.id)) { settings.rules.splice(Math.min(i, settings.rules.length), 0, JSON.parse(JSON.stringify(d))); ch = true; }
  if (ch) saveSettings(); }
let library = LS.get('library', []);
const saveLibrary = () => LS.set('library', library);
const progressOf = id => LS.get('prog.' + id, { bi: 0, si: 0 });

// ---------------- Utilidades ----------------
function toast(msg, ms = 2500) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => t.hidden = true, ms);
}
function show(screen) { $$('.screen').forEach(s => s.hidden = s.id !== screen); window.scrollTo(0, 0); }
const langKey = l => (l || 'en').toLowerCase().split(/[-_]/)[0];

// Texto que recibe la voz (no cambia lo que se ve): comillas tipográficas a simples y
// puntos o símbolos sueltos (p. ej. «cd .») dichos con palabras, para que la voz no corte la frase ni suene rara.
const SYM_WORDS = { en: { '.': 'dot', '..': 'dot dot', '...': 'dot dot dot', '|': 'pipe', '>>': 'double greater than', '>': 'greater than', '<': 'less than', '&': 'and', '~': 'tilde', '*': 'star', '#': 'hash', '$': 'dollar', '/': 'slash', '\\': 'backslash' },
  es: { '.': 'punto', '..': 'punto punto', '...': 'punto punto punto', '|': 'barra vertical', '>>': 'doble mayor que', '>': 'mayor que', '<': 'menor que', '&': 'y', '~': 'virgulilla', '*': 'asterisco', '#': 'numeral', '$': 'dólar', '/': 'diagonal', '\\': 'diagonal invertida' } };
function ttsText(t) {
  const w = SYM_WORDS[langKey(bookLang())] || SYM_WORDS.en;
  t = t.replace(/[‘’‚‛′]/g, "'").replace(/[“”„‟″]/g, '"').replace(/[‐‑‒–]/g, '-').replace(/\s*[—―]\s*/g, ', ');
  // guion con espacios = pausa de la frase («git - the stupid content tracker»), salvo entre números
  t = t.replace(/(\D)\s+--?\s+/g, '$1, ');
  // un símbolo rodeado de espacios no es puntuación de la frase: se dice su nombre
  t = t.replace(/(^|\s)(\.{1,3}|\||>>|>|<|&|~|\*|#|\$|\/|\\)(?=\s|[,;:?!]|\.(?:\s|$)|$)/g, (m, sp, sym, off, str) =>
    sym === '...' && off + m.length >= str.length ? m : sp + w[sym]);
  return t.replace(/\s+/g, ' ').replace(/\s+([,;:.!?])(?=\s|$)/g, '$1').replace(/,(\s*,)+/g, ',').trim();
}
function splitSentences(t) {
  const raw = t.split(/(?<=[.!?…]["'”’)\]]*)\s+(?=\S)/);
  const out = [];
  for (let p of raw) {
    p = p.trim(); if (!p) continue;
    const last = out[out.length - 1];
    if (last && (last.length < 30 || /\b(e\.g|i\.e|etc|Mr|Mrs|Dr|vs|Fig|cf|p|pp|No|St|Sr|Sra|Ej|Cap)\.$/i.test(last))) out[out.length - 1] = last + ' ' + p;
    else out.push(p);
  }
  const res = [];
  for (const s of out) {
    let rest = s;
    while (rest.length > 280) {
      let cut = rest.lastIndexOf(', ', 250);
      if (cut < 80) cut = rest.lastIndexOf(' ', 250);
      if (cut < 40) cut = 250;
      res.push(rest.slice(0, cut + 1).trim()); rest = rest.slice(cut + 1);
    }
    if (rest.trim()) res.push(rest.trim());
  }
  return res;
}

// ---------------- Reglas ----------------
function compileRules() {
  return settings.rules.filter(r => r.on && r.value).map(r => {
    let re = null;
    if (r.type === 'regex') { try { re = new RegExp(r.value, 'gi'); } catch (e) { re = null; } }
    return Object.assign({}, r, { re, mv: r.value.toLowerCase() });
  });
}
function computeUnits(blocks) {
  const rules = compileRules();
  return blocks.map(b => {
    if (b.k === 'img') return { type: 'skip', rule: 'imagen' }; // se ve en pantalla, la voz la salta
    for (const r of rules) {
      let hit = false;
      if (r.type === 'kind') hit = b.k === r.value;
      else if (r.type === 'marker') hit = !!b.s && b.s.toLowerCase().includes(r.mv);
      else if (r.type === 'regex' && r.re && r.action !== 'replace') { r.re.lastIndex = 0; hit = r.re.test(b.t); }
      if (hit) return r.action === 'skip' ? { type: 'skip', rule: r.name } : { type: 'notice', text: r.text || 'Ver en libro', rule: r.name };
    }
    let t = b.t;
    if (b.k === 'code') t = t.replace(/\s+/g, ' ');
    for (const r of rules) if (r.type === 'regex' && r.re && r.action === 'replace') t = t.replace(r.re, r.text || '');
    t = t.replace(/\s+/g, ' ').trim();
    return t && /[\p{L}\p{N}]/u.test(t) ? { type: 'say', text: t } : { type: 'skip', rule: 'vacío' };
  });
}

// ---------------- Voces ----------------
let voices = [];
function loadVoices() {
  if (!('speechSynthesis' in window)) return;
  voices = speechSynthesis.getVoices();
  if (!$('#screen-settings').hidden) renderSettings();
}
if ('speechSynthesis' in window) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; setTimeout(loadVoices, 800); }
const QUALITY = /natural|neural|premium|enhanced|online|wavenet|high/i;
function pickVoice(lang, uri) {
  if (uri) { const v = voices.find(v => v.voiceURI === uri); if (v) return v; }
  const k = langKey(lang);
  const cands = voices.filter(v => langKey(v.lang) === k);
  return cands.find(v => QUALITY.test(v.name)) || cands.find(v => v.default) || cands[0] || null;
}

// ---------------- Mantener activo en segundo plano ----------------
const keepAlive = (() => {
  let audio, wake;
  function silentWavUrl() {
    const sr = 8000, n = sr * 2, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
    const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr, true);
    v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, n, true);
    for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }
  return {
    async start() {
      if (settings.keepAlive) {
        if (!audio) { audio = new Audio(silentWavUrl()); audio.loop = true; audio.volume = 0.01; }
        audio.play().catch(() => {});
      }
      if (settings.wakeLock && 'wakeLock' in navigator && !wake) { try { wake = await navigator.wakeLock.request('screen'); wake.onrelease = () => wake = null; } catch (e) {} }
    },
    stop() { if (audio) audio.pause(); if (wake) { wake.release().catch(() => {}); wake = null; } },
  };
})();

// ---------------- Reproductor ----------------
const P = { sleepChapter: -1, book: null, meta: null, units: [], bi: 0, si: 0, playing: false, uid: 0, utter: null, errors: 0, sleepAt: 0, renderedCh: -1 };

// idioma en que se lee el libro: el elegido por el usuario (botón EN/ES) o el detectado en el archivo
const bookLang = () => (P.meta && P.meta.readLang) || (P.book && P.book.lang) || 'en';
const NOTICE_ES = { 'see code snippet in book': 'Ver fragmento de código en el libro', 'see table in book': 'Ver tabla en el libro', 'see equation in book': 'Ver ecuación en el libro', 'see image in book': 'Ver imagen en el libro', 'see formula in book': 'ver fórmula en el libro' };
const sayLang = t => langKey(bookLang()) === 'es' ? (NOTICE_ES[t.trim().toLowerCase()] || t.replace(/see formula in book/g, 'ver fórmula en el libro')) : t;
function sentencesOf(i) {
  const u = P.units[i]; if (!u) return [];
  if (u.type === 'say') return u.s || (u.s = splitSentences(sayLang(u.text)));
  if (u.type === 'notice') return [sayLang(u.text)];
  return [];
}
function chapterOf(bi) {
  const ch = P.book.chapters; let c = 0;
  for (let i = 0; i < ch.length; i++) if (ch[i].b <= bi) c = i; else break;
  return c;
}
function bestProgress(id) {
  const pr = progressOf(id);
  if (NATIVE && AndroidTTS.savedPos) try {
    const j = JSON.parse(AndroidTTS.savedPos(id) || 'null');
    if (j && j.key && (j.at || 0) > (pr.at || 0)) { const [bi, si] = j.key.split(':').map(Number); return { bi, si, at: j.at }; }
  } catch (e) {}
  return pr;
}
// con la Voz IA o la del navegador dentro de la app, un servicio de Android mantiene viva la app
// con la pantalla apagada y lleva los controles de audífonos / notificación / pantalla de bloqueo
const EXT = () => NATIVE && settings.engine !== 'nativo' && !!AndroidTTS.extStart;
let extSent = '';
function extUpdate(force) {
  if (!P.book) return;
  const ch = (P.book.chapters[chapterOf(P.bi)] || {}).title || '';
  const sig = P.playing + '|' + ch;
  if (!force && sig === extSent) return;
  extSent = sig;
  try { AndroidTTS.extState(!!P.playing, ch, P.book.title); } catch (e) {}
}
function saveProgress() {
  if (!P.meta) return;
  const at = Date.now();
  LS.set('prog.' + P.meta.id, { bi: P.bi, si: P.si, at });
  if (NATIVE && AndroidTTS.savePos) try { AndroidTTS.savePos(P.meta.id, P.bi + ':' + P.si, at); } catch (e) {}
  if (EXT()) extUpdate();
  P.meta.lastRead = Date.now();
}
function skipForward() {
  while (P.bi < P.units.length && P.units[P.bi].type === 'skip') { P.bi++; P.si = 0; }
}
function advanceBlock() {
  const u = P.units[P.bi]; P.bi++; P.si = 0;
  if (u && u.type === 'notice') // no repetir el mismo aviso en bloques seguidos
    while (P.bi < P.units.length && (P.units[P.bi].type === 'skip' || (P.units[P.bi].type === 'notice' && P.units[P.bi].text === u.text))) P.bi++;
}

function speak() {
  if (!P.playing) return;
  if (settings.engine === 'ia') return iaSpeak();
  if (settings.engine === 'nativo' && NATIVE) return nativeSpeak();
  if (P.sleepAt && Date.now() >= P.sleepAt) { setSleep(0); pause(); toast('Temporizador: lectura pausada'); return; }
  const start = normPos(P.bi, P.si);
  if (!start) { pause(); P.bi = P.units.length - 1; toast('Fin del libro'); return; }
  P.bi = start.bi; P.si = start.si;
  if (P.sleepChapter >= 0 && chapterOf(P.bi) !== P.sleepChapter) { setSleep(0); pause(); toast('Fin del capítulo: lectura pausada'); return; }
  saveProgress(); renderPosition();
  const id = ++P.uid;
  speechSynthesis.cancel();
  // Se dejan muchas frases en la cola del motor de voz del teléfono: así sigue hablando
  // aunque el navegador congele la página con la pantalla apagada o en segundo plano.
  P.sysQ = { id, next: start, pending: 0, utters: [] };
  setTimeout(() => sysEnqueue(id, 30), 30);
}
const studyMode = () => settings.mode === 'estudio';
function studyHold(bi) {
  // modo estudio: se detiene en el bloque de código/tabla y espera a que el usuario continúe
  P.bi = bi; P.si = 0; pause(); saveProgress(); renderPosition(true);
  toast('Modo estudio: revisa el bloque en el libro y pulsa ▶ para continuar', 5000);
}
function sysEnqueue(id, n) {
  const q = P.sysQ; if (!q || q.id !== id || P.uid !== id) return;
  for (let k = 0; k < n && q.next; k++) {
    const pos = q.next, u = P.units[pos.bi], notice = u.type === 'notice';
    if (notice && studyMode()) { q.hold = pos; if (!q.pending) studyHold(pos.bi); break; } // sin nada en cola, ningún onend avisaría
    const ut = new SpeechSynthesisUtterance(ttsText(sentencesOf(pos.bi)[pos.si]));
    const v = pickVoice(bookLang(), settings.voices[langKey(bookLang())]);
    if (v) { ut.voice = v; ut.lang = v.lang; } else ut.lang = bookLang();
    ut.rate = settings.rate; ut.pitch = settings.pitch;
    ut.onstart = () => {
      if (id !== P.uid) return;
      P.bi = pos.bi; P.si = pos.si; P.errors = 0;
      if (P.sleepAt && Date.now() >= P.sleepAt) { setSleep(0); pause(); toast('Temporizador: lectura pausada'); return; }
      if (P.sleepChapter >= 0 && chapterOf(P.bi) !== P.sleepChapter) { setSleep(0); pause(); toast('Fin del capítulo: lectura pausada'); return; }
      saveProgress(); renderPosition();
    };
    ut.onboundary = e => { if (id === P.uid && P.bi === pos.bi && P.si === pos.si && (e.name === 'word' || e.name === undefined)) highlightWord(e.charIndex, e.charLength); };
    ut.onend = () => {
      if (id !== P.uid) return;
      q.pending--;
      if (q.pending < 12 && q.next && !q.hold) sysEnqueue(id, 20);
      if (q.pending <= 0 && q.hold) { studyHold(q.hold.bi); return; }
      if (q.pending <= 0 && !q.next) { pause(); toast('Fin del libro'); }
    };
    ut.onerror = e => {
      if (id !== P.uid || e.error === 'interrupted' || e.error === 'canceled') return;
      console.warn('TTS', e.error);
      if (++P.errors > 3) { pause(); toast('El motor de voz falló: ' + e.error, 5000); return; }
      P.bi = pos.bi; P.si = pos.si; setTimeout(() => { if (id === P.uid && P.playing) speak(); }, 300);
    };
    q.utters.push(ut); if (q.utters.length > 80) q.utters.shift(); // referencias para que no se pierdan los eventos
    speechSynthesis.speak(ut);
    q.pending++;
    q.next = posAfter(pos.bi, pos.si);
  }
}

// ---------------- Voz IA (Piper, generada en el teléfono) ----------------
const IA_VOICES = {
  en: [['en_US-lessac-medium', 'Lessac · EE. UU. · hombre (≈60 MB)'], ['en_US-hfc_female-medium', 'HFC · EE. UU. · mujer (≈60 MB)'],
       ['en_US-amy-medium', 'Amy · EE. UU. · mujer (≈60 MB)'], ['en_US-ryan-high', 'Ryan · EE. UU. · hombre, alta calidad (≈115 MB)'], ['en_US-ryan-low', 'Ryan ligera · EE. UU. · hombre (≈60 MB, más rápida)'],
       ['en_GB-cori-high', 'Cori · Reino Unido · mujer, alta calidad (≈115 MB)'], ['en_US-lessac-low', 'Lessac ligera (≈60 MB, más rápida)']],
  es: [['es_MX-claude-high', 'Claude · México (≈60 MB)'], ['es_MX-ald-medium', 'Ald · México · hombre (≈60 MB)'],
       ['es_ES-davefx-medium', 'Davefx · España · hombre (≈60 MB)'], ['es_ES-sharvard-medium', 'Sharvard · España (≈75 MB)']],
};
const IA = { worker: null, reqId: 0, pending: new Map(), cache: new Map(), waiters: new Map(), busy: false, players: [new Audio(), new Audio()], cur: 0, text: '', stats: [] };
for (const a of IA.players) { a.preservesPitch = true; a.mozPreservesPitch = true; a.webkitPreservesPitch = true; a.preload = 'auto'; }
Object.defineProperty(IA, 'audio', { get() { return IA.players[IA.cur]; } });
IA.stopAll = () => IA.players.forEach(a => a.pause());
function iaSpeedInfo() {
  if (!IA.stats.length) return '';
  const ms = IA.stats.reduce((a, s) => a + s.ms, 0), sec = IA.stats.reduce((a, s) => a + s.seconds, 0);
  return `Voz IA: genera ${(sec / (ms / 1000)).toFixed(1)}× más rápido que el tiempo real (${IA.threads || 1} núcleo${IA.threads > 1 ? 's' : ''}). Para no tener pausas debe ser mayor que la velocidad elegida (${settings.rate.toFixed(1)}×).`;
}
const iaVoiceFor = lang => { const k = langKey(lang); return settings.iaVoices[k] || (IA_VOICES[k] ? IA_VOICES[k][0][0] : settings.iaVoices.en); };
function iaWorker() {
  if (IA.worker) return IA.worker;
  IA.worker = new Worker('tts-worker.js');
  if (window.__voiceBase) IA.worker.postMessage({ type: 'base', base: window.__voiceBase });
  IA.worker.onmessage = e => {
    const m = e.data;
    if (m.type === 'progress') {
      const mb = x => (x / 1048576).toFixed(0);
      const done = m.total && m.loaded >= m.total;
      $('#overlay').hidden = done; $('#overlay-msg').textContent = `Descargando la voz ${m.voice} (sólo la primera vez): ${mb(m.loaded)}${m.total ? ' de ' + mb(m.total) : ''} MB`;
      $('#overlay-bar').style.width = m.total ? Math.round(100 * m.loaded / m.total) + '%' : '30%';
    } else if (m.type === 'done') {
      const p = IA.pending.get(m.id); IA.pending.delete(m.id); if (!p) return;
      if (m.ms) { IA.lastMs = m.ms; IA.threads = m.threads; if (m.seconds) { IA.stats.push({ ms: m.ms, seconds: m.seconds }); if (IA.stats.length > 20) IA.stats.shift(); } }
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.wav);
    }
  };
  IA.worker.onerror = e => { toast('Error en el motor de voz IA: ' + (e.message || 'desconocido'), 6000); };
  return IA.worker;
}
function iaCall(msg) { return new Promise((resolve, reject) => { const id = ++IA.reqId; IA.pending.set(id, { resolve, reject }); iaWorker().postMessage(Object.assign({ id }, msg)); }); }
function normPos(bi, si) {
  while (bi < P.units.length && (P.units[bi].type === 'skip' || si >= sentencesOf(bi).length)) { bi++; si = 0; }
  return bi < P.units.length ? { bi, si } : null;
}
function posAfter(bi, si) {
  if (si + 1 < sentencesOf(bi).length) return normPos(bi, si + 1);
  const u = P.units[bi]; let b = bi + 1;
  if (u && u.type === 'notice') while (b < P.units.length && (P.units[b].type === 'skip' || (P.units[b].type === 'notice' && P.units[b].text === u.text))) b++;
  return normPos(b, 0);
}
function iaItem(pos) {
  const u = P.units[pos.bi], notice = u.type === 'notice';
  const voice = iaVoiceFor(bookLang());
  return { key: pos.bi + ':' + pos.si + ':' + voice, text: ttsText(sentencesOf(pos.bi)[pos.si]), voice };
}
const IA_AHEAD = 14;
async function iaPump() {
  if (IA.busy || !P.book) return;
  let pos = normPos(P.bi, P.si), item = null;
  for (let n = 0; pos && n < IA_AHEAD; n++, pos = posAfter(pos.bi, pos.si)) {
    const it = iaItem(pos); if (!IA.cache.has(it.key)) { item = it; break; }
  }
  if (!item) return;
  IA.busy = true;
  try {
    const buf = await iaCall({ type: 'synth', text: item.text, voice: item.voice });
    IA.cache.set(item.key, URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
    while (IA.cache.size > 40) { const [k, u] = IA.cache.entries().next().value; URL.revokeObjectURL(u); IA.cache.delete(k); }
    const w = IA.waiters.get(item.key); if (w) { IA.waiters.delete(item.key); w.resolve(); }
  } catch (e) {
    for (const w of IA.waiters.values()) w.reject(e); IA.waiters.clear();
    IA.busy = false; $('#overlay').hidden = true;
    if (P.playing) { pause(); toast('Voz IA: ' + e.message + '. ¿Hay internet para la primera descarga?', 7000); }
    return;
  }
  IA.busy = false;
  iaPump();
}
async function iaSpeak() {
  if (!P.playing) return;
  if (P.sleepAt && Date.now() >= P.sleepAt) { setSleep(0); pause(); toast('Temporizador: lectura pausada'); return; }
  const pos = normPos(P.bi, P.si);
  if (!pos) { pause(); P.bi = P.units.length - 1; toast('Fin del libro'); return; }
  P.bi = pos.bi; P.si = pos.si;
  if (P.sleepChapter >= 0 && chapterOf(P.bi) !== P.sleepChapter) { setSleep(0); pause(); toast('Fin del capítulo: lectura pausada'); return; }
  saveProgress(); renderPosition();
  if (studyMode() && P.units[pos.bi].type === 'notice') { studyHold(pos.bi); return; }
  const it = iaItem(pos), id = ++P.uid;
  iaPump();
  if (!IA.cache.has(it.key)) {
    $('#btn-play').classList.add('loading');
    try { await new Promise((resolve, reject) => IA.waiters.set(it.key, { resolve, reject })); } catch (e) { return; }
    $('#btn-play').classList.remove('loading');
    if (id !== P.uid || !P.playing) return;
  }
  // si el siguiente audio ya está precargado en el otro reproductor, se usa ese (sin hueco)
  const url = IA.cache.get(it.key);
  let a = IA.audio;
  const other = IA.players[1 - IA.cur];
  if (other.dataset.key === it.key) { IA.cur = 1 - IA.cur; a = other; }
  else if (a.dataset.key !== it.key) { a.src = url; a.dataset.key = it.key; }
  IA.text = it.text;
  a.currentTime = 0;
  a.defaultPlaybackRate = a.playbackRate = settings.rate;
  for (const p of IA.players) { p.onended = null; p.ontimeupdate = null; }
  const preloadNext = () => {
    const n = posAfter(P.bi, P.si); if (!n) return;
    const nk = iaItem(n).key, nu = IA.cache.get(nk), o = IA.players[1 - IA.cur];
    if (nu && o.dataset.key !== nk) { o.src = nu; o.dataset.key = nk; o.load(); }
  };
  a.onended = () => {
    if (id !== P.uid || !P.playing) return;
    const n = posAfter(P.bi, P.si);
    if (!n) { pause(); toast('Fin del libro'); return; }
    P.bi = n.bi; P.si = n.si; iaSpeak();
  };
  a.ontimeupdate = () => {
    if (id !== P.uid || !a.duration) return;
    // la voz IA no informa palabras: se estima por la proporción del audio ya reproducida
    const t = IA.text, ci = Math.floor(t.length * Math.min(0.999, a.currentTime / Math.max(0.1, a.duration - 0.04)));
    const start = t.lastIndexOf(' ', ci) + 1; highlightWord(start);
    preloadNext();
  };
  try { await a.play(); a.playbackRate = settings.rate; }
  catch (e) { if (id === P.uid) { pause(); toast('No se pudo reproducir el audio: ' + e.message, 5000); } }
}

// ---------------- Voz nativa (app Android: servicio en primer plano) ----------------
function nativeSpeak(startPaused) {
  const start = normPos(P.bi, P.si);
  if (!start) { pause(); P.bi = P.units.length - 1; toast('Fin del libro'); return; }
  P.bi = start.bi; P.si = start.si; saveProgress(); renderPosition();
  // Se envía cada párrafo entero como una sola locución: el motor de voz mantiene la entonación
  // y el volumen dentro del párrafo (frase por frase sonaba como si arrancara de nuevo cada vez).
  const items = [], lang = bookLang(), voice = settings.nativeVoices[langKey(lang)] || '';
  P.nativeMap = new Map();
  let pos = start, chars = 0;
  // la tanda no termina en una pausa de estudio: al continuar desde los audífonos no quedaría nada que leer
  while (pos && ((items.length < 1500 && chars < 600000) || items[items.length - 1].p)) {
    const ss = sentencesOf(pos.bi).map(ttsText), bi = pos.bi;
    let si = pos.si;
    while (si < ss.length) {
      const first = si, offs = []; let text = '';
      while (si < ss.length && (text.length + ss[si].length < 3000 || si === first)) { offs.push(text.length); text += (text ? ' ' : '') + ss[si]; if (offs.length > 1) offs[offs.length - 1] += 1; si++; }
      const key = bi + ':' + first;
      P.nativeMap.set(key, { bi, first, offs });
      const item = { k: key, t: text, l: lang, v: voice, c: chapterOf(bi) };
      if (P.units[bi].type === 'notice') { item.o = blockSource(bi); if (studyMode()) item.p = true; } // o: lo que hay en el libro, para ubicarlo en el PDF
      else if (offs.length > 1) item.q = offs;
      items.push(item);
      chars += text.length;
    }
    pos = posAfter(bi, ss.length - 1);
  }
  P.nativeLastKey = items.length ? items[items.length - 1].k : '';
  P.nativeMore = !!pos;
  AndroidTTS.play(JSON.stringify({ bookId: P.meta.id, bookTitle: P.book.title, chapters: P.book.chapters.map(c => c.title), startPaused: !!startPaused, blocks: P.units.length, items, rate: settings.rate, pitch: settings.pitch, sleepAt: P.sleepAt || 0, stopChapter: P.sleepChapter >= 0 ? P.sleepChapter : -1 }));
}
window.__native = {
  onIncoming() { checkIncoming(); },
  onMedia(cmd) {
    if (!P.book || settings.engine === 'nativo') return;
    if (cmd === 'play') { if (!P.playing) play(); }
    else if (cmd === 'pause') { if (P.playing) pause(); }
    else if (cmd === 'toggle') { P.playing ? pause() : play(); }
    else if (cmd === 'next') nav.nextPara();
    else if (cmd === 'prev') nav.prevPara();
    else if (cmd === 'stop') { if (P.playing) pause(); }
  },
  onStart(key) {
    if (!P.book || !P.playing) return;
    const m = P.nativeMap && P.nativeMap.get(key);
    const [bi, si] = m ? [m.bi, m.first] : key.split(':').map(Number);
    P.bi = bi; P.si = si; saveProgress(); renderPosition();
    if (P.nativeMore && key === P.nativeLastKey) nativeSpeak(); // se acabó la cola enviada: mandar más
  },
  onRange(key, start, end) {
    if (!P.rangeSeen) { P.rangeSeen = true; P.renderedCh = -1; }
    const m = P.nativeMap && P.nativeMap.get(key); if (!P.book || !m || m.bi !== P.bi) return;
    let k = 0; while (k + 1 < m.offs.length && m.offs[k + 1] <= start) k++;
    const si = m.first + k;
    if (si !== P.si) { P.si = si; saveProgress(); renderPosition(); }
    highlightWord(start - m.offs[k], end - start);
  },
  onHold(key) { const bi = +key.split(':')[0]; P.bi = bi; P.si = 0; P.playing = false; updatePlayBtn(); saveProgress(); renderPosition(true); toast('Modo estudio: revisa el bloque en el libro y pulsa ▶ (o el botón de tus audífonos) para continuar', 5000); },
  onState(playing) { if (settings.engine === 'nativo') { P.playing = playing; updatePlayBtn(); if (!playing) saveLibrary(); } },
  onStop(reason) {
    if (settings.engine !== 'nativo' && reason === 'user') { if (P.playing) pause(); return; }
    P.playing = false; updatePlayBtn(); saveLibrary();
    const msg = { sleep: 'Temporizador: lectura pausada', chapter: 'Fin del capítulo: lectura pausada', end: 'Fin del libro', error: 'El motor de voz falló varias veces', engine: 'No se pudo iniciar el motor de voz del teléfono' }[reason];
    if (reason === 'sleep' || reason === 'chapter') setSleep(0);
    if (msg) toast(msg, 4000);
  },
};
function nativeSync() {
  // al volver a la app: adoptar la posición a la que llegó el servicio con la pantalla apagada
  if (!NATIVE || !P.book || !P.meta) return;
  const key = settings.engine === 'nativo' ? AndroidTTS.position(P.meta.id) : '';
  if (key) { const [bi, si] = key.split(':').map(Number); if (bi < P.units.length && (bi !== P.bi || si !== P.si)) { P.bi = bi; P.si = si; saveProgress(); renderPosition(true); } }
  const playingNow = AndroidTTS.isPlaying();
  if (settings.engine === 'nativo' && P.playing !== playingNow) { P.playing = playingNow; updatePlayBtn(); }
}
let nativeVoices = [];
function loadNativeVoices() { if (NATIVE) { try { nativeVoices = JSON.parse(AndroidTTS.voices()); } catch (e) { nativeVoices = []; } } return nativeVoices; }

function play() {
  if (settings.engine === 'sistema' && !('speechSynthesis' in window)) { toast('Este navegador no tiene voces del sistema: usa la Voz IA en Ajustes'); return; }
  // modo estudio: si estamos detenidos en un bloque de código/tabla, continuar después de él
  if (studyMode() && P.book && P.units[P.bi] && P.units[P.bi].type === 'notice') { const n = posAfter(P.bi, 0); if (n) { P.bi = n.bi; P.si = n.si; } }
  clearTimeout(P.nativeT);
  P.playing = true; P.errors = 0; P.uid++;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  if (EXT()) { extSent = ''; AndroidTTS.extStart(JSON.stringify({ bookId: P.meta ? P.meta.id : '', bookTitle: P.book ? P.book.title : '', chapter: P.book ? (P.book.chapters[chapterOf(P.bi)] || {}).title || '' : '' })); extSent = 'true|' + (P.book ? (P.book.chapters[chapterOf(P.bi)] || {}).title || '' : ''); }
  else if (settings.engine !== 'nativo') keepAlive.start();
  updatePlayBtn();
  setTimeout(speak, 60);
}
function pause() {
  P.playing = false; P.uid++;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  IA.stopAll(); $('#btn-play').classList.remove('loading');
  // con la voz del teléfono se pausa sin cerrar el reproductor, para poder continuar desde los audífonos
  // en pausa el reproductor sigue en la notificación, para poder continuar desde los audífonos
  if (NATIVE) { if (settings.engine === 'nativo' && P.book) AndroidTTS.pause(); else if (!EXT()) AndroidTTS.stop(); }
  keepAlive.stop(); saveProgress(); if (EXT()) extUpdate(); saveLibrary(); updatePlayBtn();
}
function jump(bi, si = 0) {
  const was = P.playing; P.uid++;
  if (was) { if ('speechSynthesis' in window) speechSynthesis.cancel(); IA.stopAll(); }
  P.bi = Math.max(0, Math.min(bi, P.units.length - 1)); P.si = si;
  skipForward(); if (P.bi >= P.units.length) P.bi = P.units.length - 1;
  saveProgress(); renderPosition(true);
  if (was) setTimeout(() => { if (P.playing) speak(); }, 80);
  else if (NATIVE && settings.engine === 'nativo' && AndroidTTS.isActive()) { clearTimeout(P.nativeT); P.nativeT = setTimeout(() => nativeSpeak(true), 400); }
}
const prevSpoken = from => { let i = from; while (i > 0 && P.units[i - 1].type === 'skip') i--; return Math.max(0, i - 1); };
const nav = {
  nextSentence() { const ss = sentencesOf(P.bi); if (P.si + 1 < ss.length) jump(P.bi, P.si + 1); else { advanceBlock(); jump(P.bi); } },
  prevSentence() { if (P.si > 0) jump(P.bi, P.si - 1); else { const i = prevSpoken(P.bi); jump(i, Math.max(0, sentencesOf(i).length - 1)); } },
  nextPara() { advanceBlock(); jump(P.bi); },
  prevPara() { if (P.si > 0) jump(P.bi, 0); else jump(prevSpoken(P.bi)); },
  nextChapter() { const c = chapterOf(P.bi); if (c + 1 < P.book.chapters.length) jump(P.book.chapters[c + 1].b); },
  prevChapter() { const c = chapterOf(P.bi), st = P.book.chapters[c].b; jump(P.bi - st > 3 || c === 0 ? st : P.book.chapters[c - 1].b); },
};

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.metadata = new MediaMetadata({ title: P.book.chapters[chapterOf(P.bi)].title, artist: P.meta.title, album: 'Lector personalizado' });
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) {} };
  h('play', play); h('pause', pause); h('stop', pause);
  h('nexttrack', nav.nextPara); h('previoustrack', nav.prevPara);
  h('seekforward', nav.nextPara); h('seekbackward', nav.prevPara);
}

// ---------------- Biblioteca ----------------
const OTROS = '__otros__'; // sección con los libros sin carpeta
let currentFolder = LS.get('folder', '');
const folderList = () => [...new Set([...LS.get('folders', []), ...library.map(b => b.folder || '').filter(Boolean)])].sort((a, b) => a.localeCompare(b));
function renderFolders() {
  const fs = folderList();
  if (currentFolder && currentFolder !== OTROS && !fs.includes(currentFolder)) currentFolder = '';
  const chip = (v, t) => `<button class="chip${currentFolder === v ? ' on' : ''}" data-folder="${esc(v)}">${t}</button>`;
  $('#folders').innerHTML = chip('', '📂 Todas') + fs.map(f => chip(f, '📁 ' + esc(f))).join('') + chip(OTROS, 'Otros') + '<button class="chip add-folder" data-newfolder>＋ Carpeta</button>' +
    (currentFolder && currentFolder !== OTROS ? '<button class="chip del-folder" data-delfolder title="Eliminar carpeta">🗑</button>' : '');
}
let currentStatus = LS.get('status', '');
const STATUS = [['', 'Todos'], ['reading', '📖 Leyendo'], ['next', '📌 Próximos a leer'], ['new', 'Sin empezar'], ['fav', '★ Favoritos']];
function statusOf(m) {
  // abrirlo sin avanzar no cuenta como empezado
  const pr = m.lastRead ? bestProgress(m.id) : progressOf(m.id);
  return (pr.bi > 0 || pr.si > 0) ? 'reading' : 'new';
}
function matchStatus(m) {
  if (!currentStatus) return true;
  if (currentStatus === 'fav') return !!m.fav;
  if (currentStatus === 'next') return !!m.next;
  return statusOf(m) === currentStatus;
}
function renderStatus() {
  $('#status').innerHTML = STATUS.map(([v, t]) => `<button class="chip${currentStatus === v ? ' on' : ''}" data-status="${v}">${t}</button>`).join('');
}
$('#status').addEventListener('click', e => {
  const b = e.target.closest('[data-status]'); if (!b) return;
  currentStatus = b.dataset.status; LS.set('status', currentStatus); renderLibrary();
});
let searchText = '';
let sortMode = LS.get('sort', 'az');
const fold = t => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function renderLibrary() {
  renderFolders(); renderStatus();
  const list = $('#library-list');
  if (!library.length) { list.innerHTML = '<p class="empty">Tu biblioteca está vacía. Toca <b>＋ Añadir libro</b> para elegir un PDF o EPUB del teléfono.</p>'; return; }
  const shown = library.filter(b => (!currentFolder || (b.folder || '') === (currentFolder === OTROS ? '' : currentFolder)) && matchStatus(b));
  if (!shown.length && currentStatus) { list.innerHTML = `<p class="empty">No hay libros en «${STATUS.find(x => x[0] === currentStatus)[1]}»${currentFolder ? ' dentro de esta carpeta' : ''}.${currentStatus === 'fav' || currentStatus === 'next' ? ' Márcalos con ★ o 📌 en cada libro.' : ''}</p>`; return; }
  if (!shown.length && currentFolder === OTROS) { list.innerHTML = '<p class="empty">Todos tus libros están en alguna carpeta.</p>'; return; }
  if (!shown.length) { list.innerHTML = `<p class="empty">La carpeta «${esc(currentFolder)}» está vacía. Añade libros aquí con <b>＋ Añadir libro</b> o muévelos con 📁.</p>`; return; }
  const q = fold(searchText.trim());
  const found = q ? shown.filter(b => fold((b.title || '') + ' ' + (b.author || '')).includes(q)) : shown;
  if (!found.length) { list.innerHTML = `<p class="empty">Ningún libro coincide con «${esc(searchText.trim())}»${currentFolder || currentStatus ? ' en esta vista' : ''}.</p>`; return; }
  const byTitle = (a, b) => (a.title || '').localeCompare(b.title || '', 'es', { sensitivity: 'base', numeric: true });
  const sorted = found.sort(sortMode === 'recent' ? (a, b) => (b.lastRead || b.added) - (a.lastRead || a.added) : sortMode === 'za' ? (a, b) => byTitle(b, a) : byTitle);
  list.innerHTML = sorted.map(m => {
    const pr = progressOf(m.id); const pct = m.blocks ? Math.round(100 * pr.bi / Math.max(1, m.blocks - 1)) : 0;
    return `<div class="book" data-id="${m.id}">
      <div class="book-main" data-act="open"><div class="cover" data-cover="${m.id}"><span>${m.type.toUpperCase()}</span></div>
        <div class="book-info"><div class="book-title">${esc(m.title)}</div><div class="book-sub">${pct}% · ${m.lastRead && statusOf(m) === 'reading' ? 'leído ' + new Date(m.lastRead).toLocaleDateString() : 'sin empezar'}${m.folder && !currentFolder ? ' · 📁 ' + esc(m.folder) : ''}</div>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div class="tags"><button class="tag${m.fav ? ' on' : ''}" data-act="fav">${m.fav ? '★' : '☆'} Favorito</button><button class="tag${m.next ? ' on' : ''}" data-act="next">📌 Próximo</button></div></div></div>
      <div class="book-actions"><button data-act="move" title="Mover a carpeta">📁</button><button data-act="reparse" title="Volver a procesar">⟳</button><button data-act="del" title="Eliminar">🗑</button></div></div>`;
  }).join('');
  loadCovers(sorted);
}
async function loadCovers(books) {
  for (const m of books) {
    const el = document.querySelector(`[data-cover="${m.id}"]`); if (!el) continue;
    let url = await DB.get('files', 'cover:' + m.id);
    if (url === undefined && !m.noCover) url = await makeCover(m);
    if (url) { el.style.backgroundImage = `url(${url})`; el.classList.add('has'); }
  }
}
async function makeCover(m) {
  try {
    const f = await DB.get('files', m.id); if (!f) return null;
    const buf = await f.blob.arrayBuffer();
    const url = m.type === 'pdf' ? await Parsers.coverPdf(buf) : await Parsers.coverEpub(buf);
    if (url) await DB.put('files', 'cover:' + m.id, url); else { m.noCover = true; saveLibrary(); }
    return url;
  } catch (e) { console.warn('portada', e); m.noCover = true; saveLibrary(); return null; }
}
$('#folders').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.hasAttribute('data-newfolder')) { $('#folder-new').value = ''; P.moveId = null; openFolderSheet('Nueva carpeta'); return; }
  if (b.hasAttribute('data-delfolder')) {
    if (!confirm(`¿Eliminar la carpeta «${currentFolder}»? Los libros no se borran: pasan a «Todos».`)) return;
    library.forEach(x => { if (x.folder === currentFolder) delete x.folder; });
    LS.set('folders', LS.get('folders', []).filter(f => f !== currentFolder));
    currentFolder = ''; LS.set('folder', ''); saveLibrary(); renderLibrary(); return;
  }
  currentFolder = b.dataset.folder; LS.set('folder', currentFolder); renderLibrary();
});
function openFolderSheet(title) {
  $('#folder-title').textContent = title;
  const m = P.moveId && library.find(b => b.id === P.moveId);
  $('#folder-pick').innerHTML = P.moveId ? ['', ...folderList()].map(f => `<button class="chip${(m.folder || '') === f ? ' on' : ''}" data-pick="${esc(f)}">${f ? '📁 ' + esc(f) : 'Sin carpeta'}</button>`).join('') : '';
  $('#folder-sheet').hidden = false;
}
$('#folder-close').onclick = () => $('#folder-sheet').hidden = true;
$('#folder-pick').addEventListener('click', e => {
  const b = e.target.closest('[data-pick]'); if (!b) return;
  const m = library.find(x => x.id === P.moveId); if (!m) return;
  if (b.dataset.pick) m.folder = b.dataset.pick; else delete m.folder;
  saveLibrary(); $('#folder-sheet').hidden = true; renderLibrary();
});
$('#folder-create').onclick = () => {
  const name = $('#folder-new').value.trim(); if (!name) return toast('Escribe el nombre de la carpeta');
  LS.set('folders', [...new Set([...LS.get('folders', []), name])]);
  if (P.moveId) { const m = library.find(x => x.id === P.moveId); if (m) m.folder = name; saveLibrary(); }
  else { currentFolder = name; LS.set('folder', name); }
  $('#folder-sheet').hidden = true; renderLibrary();
};
$('#library-list').addEventListener('click', async e => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const id = el.closest('.book').dataset.id; const m = library.find(b => b.id === id);
  if (el.dataset.act === 'fav' || el.dataset.act === 'next') { e.stopPropagation(); m[el.dataset.act] = !m[el.dataset.act]; saveLibrary(); renderLibrary(); return; }
  if (el.dataset.act === 'open') openBook(id);
  else if (el.dataset.act === 'move') { P.moveId = id; $('#folder-new').value = ''; openFolderSheet('Mover «' + m.title + '» a…'); }
  else if (el.dataset.act === 'del') {
    if (!confirm('¿Eliminar "' + m.title + '" de la biblioteca?')) return;
    await DB.del('files', id); await DB.del('books', id); await DB.del('files', 'cover:' + id); localStorage.removeItem('lv.prog.' + id);
    library = library.filter(b => b.id !== id); saveLibrary(); renderLibrary();
  } else if (el.dataset.act === 'reparse') {
    const f = await DB.get('files', id); if (!f) return toast('No se encontró el archivo original');
    await importFile(f.blob, f.name, id);
  }
});

async function importFile(blob, name, existingId, quiet) {
  const type = /\.pdf$/i.test(name) || blob.type === 'application/pdf' ? 'pdf' : /\.epub$/i.test(name) || /epub/.test(blob.type) ? 'epub' : null;
  if (!type) return toast('Formato no compatible: ' + name);
  const ov = $('#overlay'); ov.hidden = false; $('#overlay-msg').textContent = (quiet ? 'Actualizando el libro (imágenes y formato)… ' : 'Procesando ') + name + '…';
  const prog = f => $('#overlay-bar').style.width = Math.round(f * 100) + '%';
  prog(0);
  try {
    const buf = await blob.arrayBuffer();
    const book = type === 'pdf' ? await Parsers.parsePdf(buf, prog, name) : await Parsers.parseEpub(buf, prog);
    if (!book.blocks.length) throw new Error(type === 'pdf' ? 'El PDF no tiene texto (¿es escaneado?)' : 'No se encontró texto');
    const id = existingId || (Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    if (existingId) try {
      const oldBook = await DB.get('books', id), pr = progressOf(id);
      if (oldBook && pr.bi > 0 && oldBook.blocks[pr.bi]) {
        // se busca el mismo párrafo en la versión nueva (las imágenes añaden bloques)
        const want = oldBook.blocks[pr.bi].t; let n = -1;
        const near = book.blocks.findIndex((b, j) => j >= pr.bi - 5 && b.t === want);
        n = near >= 0 ? near : book.blocks.findIndex(b => b.t === want);
        if (n >= 0 && n !== pr.bi) { LS.set('prog.' + id, { bi: n, si: pr.si || 0, at: Date.now() }); if (NATIVE && AndroidTTS.savePos) AndroidTTS.savePos(id, n + ':' + (pr.si || 0), Date.now()); }
      }
    } catch (e) {}
    await DB.put('files', id, { blob, name });
    await DB.put('books', id, book);
    const meta = { id, title: book.title, type, lang: book.lang, blocks: book.blocks.length, added: Date.now(), fileName: name };
    const old = library.find(b => b.id === id);
    if (old) { Object.assign(old, meta, { added: old.added, lastRead: old.lastRead }); delete old.noCover; }
    else { if (currentFolder && currentFolder !== OTROS) meta.folder = currentFolder; library.push(meta); }
    await DB.del('files', 'cover:' + id); // se vuelve a generar la portada
    saveLibrary(); renderLibrary();
    const counts = book.blocks.reduce((a, b) => (a[b.k] = (a[b.k] || 0) + 1, a), {});
    if (!quiet) toast(`Listo: ${book.chapters.length} capítulos, ${counts.code || 0} bloques de código, ${counts.table || 0} tablas y ${counts.img || 0} imágenes`, 4000);
    return id;
  } catch (e) {
    console.error(e); toast('Error al procesar ' + name + ': ' + e.message, 6000);
  } finally { ov.hidden = true; }
}
$('#file-input').addEventListener('change', async e => {
  const files = Array.from(e.target.files); e.target.value = '';
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  for (const f of files) await importFile(f, f.name);
});

// Libros que llegan con «Abrir con» o «Compartir» desde otra app (sólo APK)
async function sniffType(blob) {
  const b = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  const s = String.fromCharCode(...b);
  if (s.includes('%PDF-')) return 'pdf';
  return s.startsWith('PK') && s.includes('application/epub+zip') ? 'epub' : null;
}
async function importIncoming(it) {
  const res = await fetch('/incoming/' + it.id);
  if (!res.ok) throw new Error('no se pudo leer');
  const raw = await res.blob();
  // se mira el contenido: WhatsApp no siempre da la extensión ni el tipo correctos
  const type = await sniffType(raw) || (/\.epub$/i.test(it.name) ? 'epub' : null);
  if (!type) { toast('«' + it.name + '» no es un PDF ni un EPUB', 5000); return; }
  const name = it.name.replace(/\.(pdf|epub)$/i, '') + '.' + type;
  // si ya está en la biblioteca se abre ése, con su progreso, en vez de duplicarlo
  for (const m of library.filter(b => b.fileName === name || b.fileName === it.name)) {
    const f = await DB.get('files', m.id);
    if (f && f.blob.size === raw.size) return m.id;
  }
  return importFile(new Blob([raw], { type: type === 'pdf' ? 'application/pdf' : 'application/epub+zip' }), name);
}
// va a la biblioteca con el libro a la vista, sin abrirlo ni marcarlo como empezado
function showInLibrary(id) {
  const m = library.find(b => b.id === id);
  if (P.book) saveProgress();
  if (!matchStatus(m)) { currentStatus = ''; LS.set('status', ''); }
  if (currentFolder && (m.folder || '') !== (currentFolder === OTROS ? '' : currentFolder)) { currentFolder = ''; LS.set('folder', ''); }
  searchText = ''; $('#search').value = ''; $('#search-row').hidden = true;
  if (location.hash) history.replaceState(null, '', location.pathname);
  route();
  const el = document.querySelector(`.book[data-id="${id}"]`);
  if (el) { el.scrollIntoView({ block: 'center' }); el.animate([{ outline: '3px solid #4da3ff' }, { outline: '3px solid transparent' }], 2500); }
}
let incomingBusy = false;
async function checkIncoming() {
  if (!NATIVE || !AndroidTTS.takeIncoming || incomingBusy) return;
  incomingBusy = true;
  try {
    for (let items; (items = JSON.parse(AndroidTTS.takeIncoming())).length;) {
      const before = new Set(library.map(b => b.id));
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      let id;
      for (const it of items) {
        try { id = await importIncoming(it) || id; }
        catch (e) { console.error(e); toast('No se pudo añadir ' + it.name + ': ' + e.message, 6000); }
        finally { AndroidTTS.incomingDone(it.id); }
      }
      if (!id) continue;
      if (items.length === 1) toast('«' + library.find(b => b.id === id).title + '» ' + (before.has(id) ? 'ya estaba en tu biblioteca' : 'se añadió a tu biblioteca'), 4000);
      if (!P.playing) showInLibrary(id); // si está sonando otro libro, no se interrumpe
    }
  } finally { incomingBusy = false; }
}

// ---------------- Lector ----------------
async function openBook(id) {
  let book = await DB.get('books', id);
  if (!book) return toast('No se pudo abrir el libro');
  const m0 = library.find(b => b.id === id);
  if (m0 && m0.type === 'epub' && (book.pv || 0) < Parsers.PARSER_V) {
    // libro importado con una versión anterior: se vuelve a procesar para traer imágenes y formato
    const f = await DB.get('files', id);
    if (f) { await importFile(f.blob, f.name, id, true); book = (await DB.get('books', id)) || book; }
  }
  P.book = book; P.meta = library.find(b => b.id === id);
  P.units = computeUnits(book.blocks);
  const pr = bestProgress(id); P.bi = Math.min(pr.bi || 0, P.units.length - 1); P.si = pr.si || 0;
  P.renderedCh = -1;
  $('#reader-title').textContent = book.title;
  $('#seek').max = Math.max(0, P.units.length - 1);
  nativeSync();
  updateLangBtn();
  show('screen-reader'); renderPosition(true); updatePlayBtn(); setupMediaSession();
  location.hash = 'leer';
}
// imágenes del EPUB: se sacan del archivo original guardado, sólo las del capítulo que se ve
const BOOKIMG = { id: '', zip: null, urls: new Map() };
async function hydrateImages() {
  const imgs = [...document.querySelectorAll('#text img[data-src]:not([src])')];
  if (!imgs.length || !P.meta || P.meta.type !== 'epub') return;
  const id = P.meta.id;
  if (BOOKIMG.id !== id) {
    for (const u of BOOKIMG.urls.values()) URL.revokeObjectURL(u);
    BOOKIMG.id = id; BOOKIMG.urls = new Map(); BOOKIMG.zip = null;
    const f = await DB.get('files', id); if (!f || BOOKIMG.id !== id) return;
    BOOKIMG.zip = await JSZip.loadAsync(f.blob);
  }
  if (!BOOKIMG.zip) return;
  for (const im of imgs) {
    const src = im.dataset.src;
    let u = BOOKIMG.urls.get(src);
    if (!u) {
      const zf = BOOKIMG.zip.file(src); if (!zf) { im.alt = im.alt || 'Imagen no encontrada'; continue; }
      const ext = src.split('.').pop().toLowerCase();
      const type = { svg: 'image/svg+xml', png: 'image/png', gif: 'image/gif', webp: 'image/webp' }[ext] || 'image/jpeg';
      u = URL.createObjectURL(new Blob([await zf.async('arraybuffer')], { type }));
      if (BOOKIMG.id !== id) return;
      BOOKIMG.urls.set(src, u);
    }
    if (im.isConnected) im.src = u;
  }
  document.querySelectorAll('#text img[data-src]:not([src])').forEach(im => { const u = BOOKIMG.urls.get(im.dataset.src); if (u) im.src = u; });
}
function blockHtml(i) {
  const b = P.book.blocks[i], u = P.units[i];
  const cls = ['blk', 'k-' + b.k, 'u-' + u.type];
  let inner;
  if (b.k === 'code') inner = `<pre>${esc(b.t)}</pre>`;
  else if (b.k === 'h') inner = `<h3>${esc(b.t)}</h3>`;
  else if (b.h && b.k !== 'table') inner = b.h; // texto con cursivas, negritas y código (HTML limpio generado al importar)
  else if (b.k === 'img') inner = `<img class="fig" data-src="${esc(b.src)}" alt="${esc(b.t === 'image' ? '' : b.t)}" ${BOOKIMG.urls.has(b.src) ? `src="${BOOKIMG.urls.get(b.src)}"` : ''}>`;
  else if (b.k === 'table' && b.h) inner = `<div class="tbl">${b.h}</div>`;
  else inner = esc(b.t);
  const badge = u.type === 'notice' ? `<span class="badge">🔊 «${esc(u.text)}»</span>` : u.type === 'skip' && u.rule !== 'vacío' && u.rule !== 'imagen' ? `<span class="badge">🔇 Omitido: ${esc(u.rule)}</span>` : '';
  return `<div class="${cls.join(' ')}" data-i="${i}">${badge}${inner}</div>`;
}
function renderPosition(forceScroll) {
  if (!P.book) return;
  const c = chapterOf(P.bi), ch = P.book.chapters;
  if (c !== P.renderedCh) {
    const end = c + 1 < ch.length ? ch[c + 1].b : P.units.length;
    let html = '';
    for (let i = ch[c].b; i < end; i++) html += blockHtml(i);
    $('#text').innerHTML = html; P.renderedCh = c;
    $('#chapter-name').textContent = ch[c].title;
    if ('mediaSession' in navigator && navigator.mediaSession.metadata) navigator.mediaSession.metadata.title = ch[c].title;
    forceScroll = true;
  }
  const prev = $('#text .cur');
  if (prev && +prev.dataset.i !== P.bi) { prev.classList.remove('cur'); delete prev.dataset.fmt; prev.innerHTML = blockHtml(+prev.dataset.i).replace(/^<div[^>]*>|<\/div>$/g, ''); }
  const el = $(`#text [data-i="${P.bi}"]`);
  if (el) {
    el.classList.add('cur');
    const u = P.units[P.bi];
    if (u.type === 'say' && P.book.blocks[P.bi].k !== 'code') {
      const ss = sentencesOf(P.bi);
      // con la voz del teléfono (app) sólo se marca la frase si el motor informa por dónde va; si no, sólo el párrafo
      const syncS = settings.engine !== 'nativo' || P.rangeSeen;
      const b = P.book.blocks[P.bi];
      delete el.dataset.fmt; if (window.CSS && CSS.highlights) CSS.highlights.delete('w');
      if (!(b.h && b.k !== 'table' && wrapSentences(el, b.h, ss, syncS ? P.si : -1))) {
        const inner = ss.map((s, j) => `<span class="s${syncS && j === P.si ? ' on' : ''}" data-s="${j}">${esc(s)}</span>`).join(' ');
        el.innerHTML = b.k === 'h' ? `<h3>${inner}</h3>` : inner;
      }
    }
    if (settings.follow || forceScroll) {
      const r = el.getBoundingClientRect();
      if (forceScroll || r.top < 80 || r.bottom > innerHeight - 200) el.scrollIntoView({ block: 'center', behavior: forceScroll ? 'auto' : 'smooth' });
    }
  }
  $('#seek').value = P.bi;
  linkPara();
  hydrateImages().catch(e => console.warn('img', e));
  const pct = Math.round(100 * P.bi / Math.max(1, P.units.length - 1));
  $('#pos').textContent = `${pct}% · cap. ${c + 1}/${ch.length}`;
}
function openViewer(src) {
  let v = $('#viewer');
  if (!v) { v = document.createElement('div'); v.id = 'viewer'; v.innerHTML = '<button class="icon" id="viewer-close">✕</button><div class="vwrap"><img></div>'; document.body.appendChild(v);
    v.querySelector('#viewer-close').onclick = () => v.hidden = true;
    v.querySelector('img').onclick = e => e.target.classList.toggle('zoom'); }
  const im = v.querySelector('img'); im.src = src; im.classList.remove('zoom'); v.hidden = false;
}
// ---------------- Ver en la computadora ----------------
// El servicio de Android sirve una página en el WiFi local que resalta la lectura sobre el PDF.
// Con la voz del teléfono sonando, el propio servicio avisa por dónde va; en los demás casos avisa la página.
const LINK = { sent: '', on: false };
const linkable = NATIVE && !!AndroidTTS.linkStart;
const blockSource = bi => P.book.blocks[bi].t.slice(0, 1500);
function linkPara() {
  if (!LINK.on || !P.book || !P.meta || (settings.engine === 'nativo' && P.playing)) return;
  const at = normPos(P.bi, 0); if (!at) return; // en una imagen o portada cuenta lo siguiente que se leerá
  const bi = at.bi, u = P.units[bi], key = P.meta.id + ':' + bi; if (key === LINK.sent) return;
  LINK.sent = key;
  const text = i => P.units[i].type === 'say' ? sentencesOf(i).join(' ') : blockSource(i);
  let after = '';
  for (let i = bi + 1; i < P.units.length && i < bi + 8 && after.length < 400; i++) if (P.units[i].type !== 'skip') after += ' ' + text(i);
  const q = []; if (u.type === 'say') { let n = 0; for (const s of sentencesOf(bi)) { q.push(n); n += s.length + 1; } }
  AndroidTTS.linkPublish('para', JSON.stringify({ id: P.meta.id, title: P.book.title, t: text(bi), notice: u.type === 'notice', after: after.slice(0, 400), q, f: bi / P.units.length }));
}
function linkWord(ci, len) {
  if (!LINK.on || ci == null || settings.engine === 'nativo' || !P.book || P.units[P.bi].type !== 'say') return;
  const ss = sentencesOf(P.bi); let s = ci; for (let j = 0; j < P.si; j++) s += ss[j].length + 1;
  AndroidTTS.linkPublish('word', JSON.stringify({ s, e: s + (len || 1) }));
}
function linkSet(on) {
  if (!linkable) return;
  let info = { on: false };
  if (on) { try { info = JSON.parse(AndroidTTS.linkStart()); } catch (e) {} if (!info.on) toast('No se pudo abrir la conexión con la computadora', 5000); }
  else AndroidTTS.linkStop();
  LINK.on = info.on; LINK.sent = ''; settings.link = on; saveSettings();
  $('#btn-link').classList.toggle('on', LINK.on);
  linkPara();
}
function renderLink() {
  $('#link-on').checked = LINK.on;
  if (!LINK.on) { $('#link-info').innerHTML = '<p class="hint">Escuchas el libro en el teléfono y en la computadora ves el PDF con la palabra que suena resaltada. Los dos deben estar en la misma red WiFi.</p>'; return; }
  let info = {}; try { info = JSON.parse(AndroidTTS.linkInfo()); } catch (e) {}
  const urls = info.urls || [];
  $('#link-info').innerHTML = (urls.length ? `<p>1. En el navegador de la computadora abre:</p>${urls.map(u => `<p class="link-url">${esc(u)}</p>`).join('')}
    <p>2. Escribe este código: <b class="link-code">${esc(info.code || '')}</b></p><p>3. Elige allí el PDF de este libro.</p>` : '<p class="warn">El teléfono no está conectado a una red WiFi.</p>') +
    `<p class="hint">${info.clients ? '✓ Computadora conectada' : 'Esperando a la computadora…'}</p>`;
}
if (linkable) {
  $('#btn-link').hidden = false;
  $('#btn-link').onclick = () => { renderLink(); $('#link').hidden = false; clearInterval(LINK.t); LINK.t = setInterval(renderLink, 2000); };
  $('#link-close').onclick = () => { $('#link').hidden = true; clearInterval(LINK.t); };
  $('#link-on').onchange = e => { linkSet(e.target.checked); renderLink(); };
  if (settings.link) linkSet(true);
}
function updatePlayBtn() {
  $('#btn-play').textContent = P.playing ? '⏸' : '▶';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = P.playing ? 'playing' : 'paused';
}
$('#text').addEventListener('click', e => {
  const fig = e.target.closest('img.fig'); if (fig && fig.src) { openViewer(fig.src); return; }
  const el = e.target.closest('.blk'); if (!el) return;
  const sp = e.target.closest('.s');
  jump(+el.dataset.i, sp && +el.dataset.i === P.bi ? +sp.dataset.s : 0);
});
$('#btn-play').onclick = () => P.playing ? pause() : play();
$('#btn-ps').onclick = nav.prevSentence; $('#btn-ns').onclick = nav.nextSentence;
$('#btn-pp').onclick = nav.prevPara; $('#btn-np').onclick = nav.nextPara;
$('#btn-pc').onclick = nav.prevChapter; $('#btn-nc').onclick = nav.nextChapter;
$('#seek').addEventListener('input', e => { const i = +e.target.value; $('#pos').textContent = Math.round(100 * i / Math.max(1, P.units.length - 1)) + '% (suelta para saltar)'; });
$('#seek').addEventListener('change', e => jump(+e.target.value));
$('#btn-back').onclick = () => { history.back(); };
function updateLangBtn() { $('#btn-lang').textContent = langKey(bookLang()) === 'es' ? 'ES' : 'EN'; }
$('#btn-lang').onclick = () => {
  if (!P.book || !P.meta) return;
  const was = P.playing; if (was) pause();
  P.meta.readLang = langKey(bookLang()) === 'es' ? 'en' : 'es';
  saveLibrary();
  P.units = computeUnits(P.book.blocks); P.renderedCh = -1;
  updateLangBtn(); renderPosition(true);
  toast(P.meta.readLang === 'es' ? 'Este libro se leerá en español' : 'This book will be read in English (inglés)', 3000);
  if (was) play();
};
$('#btn-toc').onclick = () => {
  const c = chapterOf(P.bi);
  $('#toc-list').innerHTML = P.book.chapters.map((ch, i) => `<li class="${i === c ? 'on' : ''}" data-b="${ch.b}">${esc(ch.title)}</li>`).join('');
  $('#toc').hidden = false;
  const on = $('#toc-list .on'); if (on) on.scrollIntoView({ block: 'center' });
};
$('#toc-list').addEventListener('click', e => { const li = e.target.closest('li'); if (!li) return; $('#toc').hidden = true; jump(+li.dataset.b); });
$('#toc-close').onclick = () => $('#toc').hidden = true;
$('#rate').addEventListener('input', e => { $('#rate-val').textContent = (+e.target.value).toFixed(1) + '×'; });
$('#rate').addEventListener('change', e => setRate(+e.target.value));
function setSleep(min, chapter) {
  P.sleepAt = min ? Date.now() + min * 60000 : 0;
  P.sleepChapter = chapter ? chapterOf(P.bi) : -1;
  updateSleepLabel();
}
function updateSleepLabel() {
  const b = $('#btn-sleep');
  if (P.sleepAt) { const m = Math.max(0, Math.ceil((P.sleepAt - Date.now()) / 60000)); b.textContent = '⏲ ' + m + ' min'; b.classList.add('on'); }
  else if (P.sleepChapter >= 0) { b.textContent = '⏲ fin cap.'; b.classList.add('on'); }
  else { b.textContent = '⏲ Pausa'; b.classList.remove('on'); }
}
setInterval(() => {
  updateSleepLabel();
  // si el temporizador vence en mitad de una frase larga, pausa igual
  if (P.sleepAt && Date.now() >= P.sleepAt && P.playing) { setSleep(0); pause(); toast('Temporizador: lectura pausada'); }
}, 15000);
$('#btn-sleep').onclick = () => { $('#sleep').hidden = false; };
$('#sleep-close').onclick = () => { $('#sleep').hidden = true; };
$('#sleep').addEventListener('click', e => {
  const b = e.target.closest('[data-min]'); if (!b) return;
  const v = b.dataset.min;
  if (v === 'custom') { const m = parseInt($('#sleep-custom').value, 10); if (!(m > 0)) return toast('Escribe los minutos'); setSleep(m); toast(`Se pausará en ${m} minutos`); }
  else if (v === 'chapter') { setSleep(0, true); toast('Se pausará al terminar este capítulo'); }
  else if (v === '0') { setSleep(0); toast('Temporizador desactivado'); }
  else { setSleep(+v); toast(`Se pausará en ${v} minutos`); }
  $('#sleep').hidden = true;
});
function setRate(r) {
  settings.rate = Math.round(Math.max(0.5, Math.min(3, r)) * 10) / 10; saveSettings();
  $('#rate').value = settings.rate; $('#rate-val').textContent = settings.rate.toFixed(1) + '×';
  if (settings.engine === 'ia') IA.players.forEach(p => { p.playbackRate = p.defaultPlaybackRate = settings.rate; });
  else if (P.playing) jump(P.bi, P.si);
}
$('#rate-down').onclick = () => setRate(settings.rate - 0.1);
$('#rate-up').onclick = () => setRate(settings.rate + 0.1);

// Marca cada frase dentro del HTML con formato (cursivas, código…) sin cambiar lo que se ve.
// Devuelve false si alguna frase no se encuentra (p. ej. una regla cambió el texto): entonces se usa el texto simple.
function wrapSentences(el, html, ss, cur) {
  el.innerHTML = html;
  const nodes = [], tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let full = '', lastSpace = true;
  for (let n; (n = tw.nextNode());) {
    let t = n.nodeValue.replace(/\s+/g, ' ');
    if (lastSpace && t.startsWith(' ')) t = t.slice(1);
    if (n.nodeValue !== t) n.nodeValue = t;
    if (!t) continue;
    nodes.push({ n, start: full.length }); full += t; lastSpace = t.endsWith(' ');
  }
  const ranges = []; let from = 0;
  for (let j = 0; j < ss.length; j++) {
    const target = ss[j].replace(/\s+/g, ' ').trim();
    const at = full.indexOf(target, from);
    if (at < 0 || !target) { el.innerHTML = ''; return false; }
    ranges.push([at, at + target.length, j]); from = at + target.length;
  }
  for (let r = ranges.length - 1; r >= 0; r--) {
    const [a, z, j] = ranges[r];
    for (let k = nodes.length - 1; k >= 0; k--) {
      const { n, start } = nodes[k], end = start + n.nodeValue.length;
      if (end <= a || start >= z) continue;
      const s0 = Math.max(a, start) - start, s1 = Math.min(z, end) - start;
      if (s1 < n.nodeValue.length) n.splitText(s1);
      const mid = s0 > 0 ? n.splitText(s0) : n;
      const sp = document.createElement('span'); sp.className = 's' + (j === cur ? ' on' : ''); sp.dataset.s = j;
      mid.parentNode.insertBefore(sp, mid); sp.appendChild(mid);
    }
  }
  el.dataset.fmt = '1';
  return true;
}
function highlightWord(ci, len) {
  linkWord(ci, len);
  const cur = $('#text .cur');
  if (cur && cur.dataset.fmt) return highlightWordFmt(cur, ci, len);
  const span = $('#text .s.on'); if (!span || ci == null) return;
  const t = span.dataset.t || (span.dataset.t = span.textContent);
  if (!len) { const m = /^[^\s]+/.exec(t.slice(ci)); len = m ? m[0].length : 0; }
  if (!len) return;
  span.innerHTML = esc(t.slice(0, ci)) + '<mark class="w">' + esc(t.slice(ci, ci + len)) + '</mark>' + esc(t.slice(ci + len));
  if (settings.follow) { const w = span.querySelector('.w'), r = w.getBoundingClientRect(); if (r.top < 80 || r.bottom > innerHeight - 200) w.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
}

// palabra que suena dentro de un párrafo con formato: se marca con la API de resaltado (no toca el HTML)
function highlightWordFmt(cur, ci, len) {
  if (ci == null || !window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
  const spans = [...cur.querySelectorAll('.s.on')]; if (!spans.length) return;
  const text = spans.map(s => s.textContent).join('');
  if (!len) { const m = /^[^\s]+/.exec(text.slice(ci)); len = m ? m[0].length : 0; }
  if (!len) return;
  let off = 0; const range = document.createRange(); let started = false;
  for (const sp of spans) {
    const tn = sp.firstChild, L = sp.textContent.length;
    if (!tn) { off += L; continue; }
    if (!started && ci < off + L) { range.setStart(tn, ci - off); started = true; }
    if (started && ci + len <= off + L) { range.setEnd(tn, ci + len - off); break; }
    off += L;
  }
  if (!started) return;
  CSS.highlights.set('w', new Highlight(range));
  if (settings.follow) { const r = range.getBoundingClientRect(); if (r.top < 80 || r.bottom > innerHeight - 200) cur.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
}

// ---------------- Ajustes ----------------
function voiceOptions(lang, selected) {
  const k = langKey(lang);
  const list = voices.filter(v => langKey(v.lang) === k);
  const others = voices.filter(v => langKey(v.lang) !== k);
  const opt = v => `<option value="${esc(v.voiceURI)}" ${v.voiceURI === selected ? 'selected' : ''}>${esc(v.name)} (${esc(v.lang)})${v.localService ? '' : ' ☁'}</option>`;
  return `<option value="">Automática</option>${list.map(opt).join('')}${others.length ? '<optgroup label="Otros idiomas">' + others.map(opt).join('') + '</optgroup>' : ''}`;
}
function renderSettings() {
  const langs = [...new Set(['en', 'es', ...library.map(b => langKey(b.lang))])];
  const names = { en: 'inglés', es: 'español', fr: 'francés', pt: 'portugués', de: 'alemán', it: 'italiano' };
  const iaSel = (k, label) => `<label>${label}<div class="row"><select data-ia="${k}">${IA_VOICES[k].map(([id, n]) => `<option value="${id}" ${settings.iaVoices[k] === id ? 'selected' : ''}>${n}</option>`).join('')}</select><button data-iatest="${k}">Probar</button></div><span class="hint" data-iastat="${k}"></span></label>`;
  const nv = loadNativeVoices();
  const nSel = (k, label) => `<label>${label}<div class="row"><select data-nv="${k}"><option value="">Automática</option>${nv.filter(v => langKey(v.lang) === k).map(v => `<option value="${esc(v.name)}" ${settings.nativeVoices[k] === v.name ? 'selected' : ''}>${esc(v.name)}${v.network ? ' ☁' : ''}</option>`).join('')}</select><button data-nvtest="${k}">Probar</button></div></label>`;
  let engHtml = '';
  if (NATIVE) { try { const e = JSON.parse(AndroidTTS.engines()); engHtml = `<label>Motor de voz del teléfono<select id="nv-engine"><option value="">Predeterminado (${esc(e.default || '')})</option>${(e.engines || []).map(x => `<option value="${esc(x.name)}" ${e.selected === x.name ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>`; } catch (err) {} }
  const opt = (v, t) => `<option value="${v}" ${settings.engine === v ? 'selected' : ''}>${t}</option>`;
  $('#engine').innerHTML = `<label>Motor de voz<select id="set-engine">${NATIVE ? opt('nativo', 'Voz del teléfono (app): sigue con la pantalla apagada') : ''}${opt('ia', 'Voz IA (Piper): velocidad real' + (NATIVE ? '' : ' y sigue con la pantalla apagada'))}${opt('sistema', 'Voces del teléfono (navegador)')}</select></label>
    <div ${settings.engine === 'nativo' ? '' : 'hidden'}>${engHtml}${nv.length ? '' : '<p class="warn">Cargando voces del teléfono… vuelve a abrir Ajustes en unos segundos.</p>'}${nSel('en', 'Voz para libros en inglés')}${nSel('es', 'Voz para libros en español')}
    <div class="row"><button id="nv-settings">Ajustes de voz del teléfono</button>${NATIVE && AndroidTTS.batteryOptimized() ? '<button id="nv-battery">Permitir uso en segundo plano</button>' : ''}</div></div>
    <div ${settings.engine === 'ia' ? '' : 'hidden'}>${iaSel('en', 'Voz IA para libros en inglés')}${iaSel('es', 'Voz IA para libros en español')}
    <p class="hint">La voz se descarga una sola vez (necesita internet) y queda guardada en el teléfono. Después funciona sin conexión.</p></div>`;
  iaStatus();
  $('#voices').hidden = settings.engine !== 'sistema';
  $('#voices').innerHTML = (voices.length ? '' : '<p class="warn">El navegador no informa voces todavía. Si sigue vacío, instala o activa un motor de texto a voz en Ajustes del teléfono → Accesibilidad → Texto a voz, o prueba otro navegador.</p>') +
    langs.map(l => `<label>Voz para libros en ${names[l] || l}<div class="row"><select data-lang="${l}">${voiceOptions(l, settings.voices[l])}</select><button data-test="${l}">Probar</button></div></label>`).join('') +
''; // los avisos usan la voz del libro
  $('#set-rate').value = settings.rate; $('#set-pitch').value = settings.pitch;
  $('#set-rate-v').textContent = settings.rate.toFixed(1) + '×'; $('#set-pitch-v').textContent = settings.pitch.toFixed(1);
  $('#set-mode').value = settings.mode || 'audiolibro';
  $('#set-keep').checked = settings.keepAlive; $('#set-wake').checked = settings.wakeLock; $('#set-follow').checked = settings.follow;
  renderRules();
  $('#diag-ia').textContent = iaSpeedInfo() + (window.crossOriginIsolated ? '' : ' (Modo de varios núcleos no activo: recarga la app una vez.)');
  $('#diag').textContent = `Voces disponibles: ${voices.length} · Síntesis de voz: ${'speechSynthesis' in window ? 'sí' : 'NO'} · Navegador: ${navigator.userAgent}`;
}
$('#voices').addEventListener('change', e => {
  const s = e.target; if (s.tagName !== 'SELECT') return;
  if (s.id === 'notice-voice') { settings.noticeVoice = s.value; const v = voices.find(v => v.voiceURI === s.value); if (v) settings.noticeLang = langKey(v.lang); }
  else settings.voices[s.dataset.lang] = s.value;
  saveSettings();
});
$('#voices').addEventListener('click', e => {
  const b = e.target.closest('[data-test]'); if (!b) return;
  const l = b.dataset.test; speechSynthesis.cancel();
  const v = l === 'notice' ? pickVoice(settings.noticeLang, settings.noticeVoice) : pickVoice(l, settings.voices[l]);
  const samples = { es: 'Hola Oscar, así suena esta voz.', en: 'Hello! This is how this voice sounds when reading your books.' };
  const ut = new SpeechSynthesisUtterance(l === 'notice' ? samples.es : samples[l] || samples.en);
  if (v) { ut.voice = v; ut.lang = v.lang; } ut.rate = settings.rate; ut.pitch = settings.pitch;
  speechSynthesis.speak(ut);
});
async function iaStatus() {
  if (!('caches' in window)) return;
  const c = await caches.open('lector-voces-v1');
  for (const k of ['en', 'es']) {
    const el = document.querySelector(`[data-iastat="${k}"]`); if (!el) continue;
    const id = settings.iaVoices[k], parts = id.split('-');
    const url = `${window.__voiceBase || 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/'}${parts[0].split('_')[0]}/${parts[0]}/${parts.slice(1, -1).join('-')}/${parts[parts.length - 1]}/${id}.onnx`;
    el.textContent = (await c.match(url)) ? '✓ Descargada en el teléfono' : 'Se descargará al usarla por primera vez';
  }
}
$('#engine').addEventListener('change', e => {
  if (e.target.id === 'nv-engine') { AndroidTTS.setEngine(e.target.value); settings.nativeVoices = { en: '', es: '' }; saveSettings(); setTimeout(renderSettings, 1500); return; }
  if (e.target.dataset.nv) { settings.nativeVoices[e.target.dataset.nv] = e.target.value; saveSettings(); return; }
  if (e.target.id === 'set-engine') { settings.engine = e.target.value; saveSettings(); renderSettings(); }
  else if (e.target.dataset.ia) { settings.iaVoices[e.target.dataset.ia] = e.target.value; saveSettings(); iaStatus(); }
});
$('#engine').addEventListener('click', async e => {
  if (e.target.id === 'nv-settings') { AndroidTTS.openTtsSettings(); return; }
  if (e.target.id === 'nv-battery') { AndroidTTS.askBattery(); return; }
  const nb = e.target.closest('[data-nvtest]');
  if (nb) { const k = nb.dataset.nvtest; AndroidTTS.preview(k === 'es' ? 'Hola Oscar, así suena esta voz.' : 'Hello! This is how this voice sounds when it reads your books. See code snippet in book.', k === 'es' ? 'es-MX' : 'en-US', settings.nativeVoices[k] || '', settings.rate, settings.pitch); return; }
  const b = e.target.closest('[data-iatest]'); if (!b) return;
  const k = b.dataset.iatest; b.disabled = true; b.textContent = 'Generando…';
  try {
    const t0 = Date.now();
    const buf = await iaCall({ type: 'synth', voice: settings.iaVoices[k], text: k === 'es' ? 'Hola Oscar, así suena esta voz.' : 'Hello! This is how this voice sounds when it reads your books. See code snippet in book.' });
    const a = new Audio(URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
    a.preservesPitch = true; a.playbackRate = settings.rate; await a.play();
    $('#diag-ia').textContent = iaSpeedInfo() || `Frase generada en ${Date.now() - t0} ms.`;
  } catch (err) { toast('Voz IA: ' + err.message, 6000); }
  $('#overlay').hidden = true; b.disabled = false; b.textContent = 'Probar'; iaStatus();
});
$('#set-rate').oninput = e => { settings.rate = +e.target.value; $('#set-rate-v').textContent = settings.rate.toFixed(1) + '×'; saveSettings(); };
$('#set-pitch').oninput = e => { settings.pitch = +e.target.value; $('#set-pitch-v').textContent = settings.pitch.toFixed(1); saveSettings(); };
$('#set-keep').onchange = e => { settings.keepAlive = e.target.checked; saveSettings(); };
$('#set-wake').onchange = e => { settings.wakeLock = e.target.checked; saveSettings(); };
$('#set-mode').onchange = e => { settings.mode = e.target.value; saveSettings(); if (P.playing) jump(P.bi, P.si); };
$('#set-follow').onchange = e => { settings.follow = e.target.checked; saveSettings(); };

const TYPE_LABEL = { kind: 'Tipo de bloque', marker: 'Marca en el EPUB contiene', regex: 'Texto que coincide con (expresión regular)' };
function renderRules() {
  $('#rules').innerHTML = settings.rules.map((r, i) => `<div class="rule" data-i="${i}">
    <div class="row"><input type="checkbox" data-f="on" ${r.on ? 'checked' : ''}><input data-f="name" value="${esc(r.name)}" class="grow"><button data-del title="Eliminar regla">✕</button></div>
    <div class="row"><select data-f="type">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${r.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
    ${r.type === 'kind' ? `<select data-f="value">${[['code', 'Código'], ['table', 'Tabla'], ['math', 'Ecuación'], ['hdr', 'Encabezado/pie de página (PDF)'], ['h', 'Título']].map(([k, v]) => `<option value="${k}" ${r.value === k ? 'selected' : ''}>${v}</option>`).join('')}</select>` : `<input data-f="value" class="grow" value="${esc(r.value)}" placeholder="${r.type === 'marker' ? 'ej. data-type=note' : 'ej. Figura \\d+'}">`}</div>
    <div class="row"><select data-f="action">
      <option value="notice" ${r.action === 'notice' ? 'selected' : ''}>Reemplazar todo el bloque por un aviso</option>
      <option value="skip" ${r.action === 'skip' ? 'selected' : ''}>Omitir en silencio</option>
      ${r.type === 'regex' ? `<option value="replace" ${r.action === 'replace' ? 'selected' : ''}>Cambiar sólo el texto que coincide</option>` : ''}
    </select>${r.action !== 'skip' ? `<input data-f="text" class="grow" value="${esc(r.text || '')}" placeholder="${r.action === 'replace' ? '(vacío = quitar)' : 'Texto del aviso'}">` : ''}</div></div>`).join('');
}
$('#rules').addEventListener('change', e => {
  const box = e.target.closest('.rule'); if (!box) return;
  const r = settings.rules[+box.dataset.i], f = e.target.dataset.f;
  r[f] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  if (f === 'type') { r.value = r.type === 'kind' ? 'code' : ''; if (r.type !== 'regex' && r.action === 'replace') r.action = 'notice'; }
  if (r.type === 'regex' && f === 'value') { try { new RegExp(r.value); } catch (err) { toast('Expresión regular no válida'); } }
  saveSettings(); if (f === 'type' || f === 'action') renderRules();
});
$('#rules').addEventListener('click', e => {
  if (!e.target.matches('[data-del]')) return;
  settings.rules.splice(+e.target.closest('.rule').dataset.i, 1); saveSettings(); renderRules();
});
$('#rule-add').onclick = () => { settings.rules.push({ id: 'r' + Date.now(), on: true, name: 'Nueva regla', type: 'regex', value: '', action: 'notice', text: 'Ver en libro' }); saveSettings(); renderRules(); };
$('#rule-reset').onclick = () => { if (confirm('¿Restaurar las reglas por defecto?')) { settings.rules = JSON.parse(JSON.stringify(DEFAULT_RULES)); saveSettings(); renderRules(); } };

// ---------------- Navegación entre pantallas ----------------
$('#btn-settings').onclick = () => { location.hash = 'ajustes'; };
$('#sort').value = sortMode;
$('#sort').onchange = e => { sortMode = e.target.value; LS.set('sort', sortMode); renderLibrary(); };
$('#search').oninput = e => { searchText = e.target.value; renderLibrary(); };
$('#btn-search').onclick = () => {
  const row = $('#search-row'); row.hidden = !row.hidden;
  if (row.hidden) { searchText = ''; $('#search').value = ''; renderLibrary(); } else $('#search').focus();
};
$('#btn-settings2').onclick = () => { location.hash = 'ajustes'; };
function route() {
  const h = location.hash.slice(1);
  if (h === 'ajustes') { renderSettings(); show('screen-settings'); }
  else if (h === 'leer' && P.book) {
    // al volver de ajustes, aplicar cambios de reglas
    const units = computeUnits(P.book.blocks);
    if (JSON.stringify(units.map(u => u.type + (u.text || ''))) !== JSON.stringify(P.units.map(u => u.type + (u.text || '')))) { P.units = units; P.renderedCh = -1; }
    show('screen-reader'); renderPosition(true);
  } else {
    if (P.playing) pause();
    P.book = null; renderLibrary(); show('screen-library');
  }
}
window.addEventListener('hashchange', route);
$('#btn-settings-back').onclick = () => history.back();
document.addEventListener('visibilitychange', () => { if (document.hidden) { saveProgress(); saveLibrary(); } else nativeSync(); });
window.addEventListener('pagehide', () => { saveProgress(); saveLibrary(); });

$('#rate').value = settings.rate; $('#rate-val').textContent = settings.rate.toFixed(1) + '×';
updateSleepLabel();
if (location.hash) history.replaceState(null, '', location.pathname);
route();
checkIncoming();
if (!NATIVE && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  const reloadForIsolation = () => { if (!window.crossOriginIsolated && navigator.serviceWorker.controller && !sessionStorage.getItem('lv.coi')) { sessionStorage.setItem('lv.coi', '1'); location.reload(); } };
  // el service worker añade las cabeceras que permiten usar varios núcleos para la Voz IA; hace falta recargar una vez
  navigator.serviceWorker.register('sw.js').then(reloadForIsolation).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', reloadForIsolation);
}
