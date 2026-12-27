'use strict';
/* Busca en el texto del PDF el párrafo que lee el teléfono (que viene del EPUB).
   Se comparan sólo letras y números seguidos, así no importan los cortes de línea, guiones, comillas ni espacios. */
const Align = (() => {
  const KEEP = /[\p{L}\p{N}]/u;
  const cache = new Map();
  // letras y números normalizados de un carácter («ﬁ» → «fi», «É» → «e», «·» → «»)
  function fold(ch) {
    let r = cache.get(ch);
    if (r === undefined) { r = [...ch.normalize('NFKD').toLowerCase()].filter(c => KEEP.test(c)).join(''); cache.set(ch, r); }
    return r;
  }
  const norm = s => { let o = ''; for (const c of s) o += fold(c); return o; };

  /* pages: por página, lista de textos en orden. Devuelve S (todo el libro) y, por carácter, en qué texto y posición está. */
  function buildIndex(pages) {
    const parts = [], item = [], off = [], items = [];
    pages.forEach((strs, p) => strs.forEach((str, i) => {
      const id = items.length; items.push({ p, i });
      let o = 0, buf = '';
      for (const c of str) { const f = fold(c); for (let k = 0; k < f.length; k++) { item.push(id); off.push(o); } buf += f; o += c.length; }
      parts.push(buf);
    }));
    return { S: parts.join(''), item: Uint32Array.from(item), off: Uint32Array.from(off), items };
  }

  function wordsOf(t) {
    const out = []; let n = 0;
    for (const m of t.matchAll(/\S+/g)) { const w = norm(m[0]); out.push({ a: m.index, z: m.index + m[0].length, w, n }); n += w.length; }
    return out;
  }

  const SEED = 18;
  // ¿dónde empieza Q dentro de S[from, to)? Cada trozo de Q encontrado vota por un inicio.
  function vote(S, Q, from, to, frac) {
    const len = Math.min(SEED, Q.length), starts = [];
    if (len < 3) return null;
    const step = Math.max(1, Math.min(9, Math.floor((Q.length - len) / 12) || 1));
    let seeds = 0; const hits = [];
    for (let o = 0; o + len <= Q.length && seeds < 60; o += step, seeds++) {
      const key = Q.slice(o, o + len); let at = S.indexOf(key, from), n = 0;
      while (at >= 0 && at < to && n++ < 40) { hits.push([at - o, seeds]); at = S.indexOf(key, at + 1); }
    }
    if (!hits.length) return null;
    hits.sort((a, b) => a[0] - b[0]);
    // grupo de inicios casi iguales (un pie de página en medio los separa un poco) con más trozos distintos
    let best = null;
    for (let i = 0, j = 0; i < hits.length; i++) {
      if (j < i) j = i;
      while (j < hits.length && hits[j][0] - hits[i][0] <= 160) j++;
      const got = new Set(); for (let k = i; k < j; k++) got.add(hits[k][1]);
      const dist = Math.abs(hits[i][0] / S.length - frac);
      if (!best || got.size > best.votes || (got.size === best.votes && dist < best.dist)) best = { votes: got.size, dist, start: hits[i][0] };
    }
    return { start: Math.max(0, best.start), score: best.votes / seeds };
  }

  /* para: { t, after, f }. hint: posición de la lectura anterior en S, o -1.
     Devuelve { words: [{a, z, s, e}], end } con s..e en S (s = -1 si esa palabra no está en el PDF), o null. */
  function locate(idx, para, hint) {
    const S = idx.S, words = wordsOf(para.t), body = words.map(w => w.w).join('');
    if (!body) return null;
    const Q = body + norm(para.after || ''), frac = para.f == null ? 0.5 : para.f;
    const head = Q.slice(0, Math.max(240, Math.min(body.length, 500)));
    let v = hint >= 0 ? vote(S, head, Math.max(0, hint - 1500), Math.min(S.length, hint + 9000), Math.min(1, hint / S.length)) : null;
    if (!v || v.score < 0.3) { const g = vote(S, head, 0, S.length, frac); if (g && (!v || g.score > v.score)) v = g; }
    let r = v && v.score >= 0.12 ? track(S, Q, body, words, v.start) : null;
    if (r) return r;
    // frases cortas cuyo alrededor cambia entre EPUB y PDF (notas al pie, listas, recuadros): se busca sólo la frase
    if (hint >= 0 && body.length >= 8) {
      v = vote(S, body, Math.max(0, hint - 300), Math.min(S.length, hint + 5000), hint / S.length);
      if (v && v.score >= 0.5 && (r = track(S, body, body, words, v.start))) return r;
    }
    if (body.length < 18) return null;
    v = vote(S, body, 0, S.length, frac);
    return v && v.score >= 0.5 ? track(S, body, body, words, v.start) : null;
  }
  // sigue el párrafo palabra por palabra desde start; null si casi nada coincide
  function track(S, Q, body, words, start) {
    let cur = Math.max(0, start - 4), mapped = 0;
    const res = words.map(w => {
      const r = { a: w.a, z: w.z, s: -1, e: -1 };
      if (!w.w) return r;
      let at = -1;
      if (S.startsWith(w.w, cur)) at = cur;
      else {
        const short = Q.slice(w.n, w.n + Math.max(12, w.w.length)), long = Q.slice(w.n, w.n + Math.max(24, w.w.length));
        at = S.indexOf(short, cur); if (at > cur + 80) at = -1;
        // salto por un pie de página, una figura o una nota intercalada
        if (at < 0 && long.length >= 16) { at = S.indexOf(long, cur); if (at > cur + 4000) at = -1; }
      }
      if (at >= 0) { r.s = at; r.e = cur = at + w.w.length; mapped += w.w.length; }
      return r;
    });
    if (mapped < body.length * 0.25) return null;
    return { words: res, end: cur, ratio: mapped / body.length };
  }
  const wordAt = (loc, ci) => { let k = -1; for (let i = 0; i < loc.words.length && loc.words[i].a <= ci; i++) k = i; return k; };
  return { norm, buildIndex, locate, wordAt };
})();
if (typeof module !== 'undefined') module.exports = Align;
