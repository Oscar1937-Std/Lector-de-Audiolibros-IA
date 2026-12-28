'use strict';
/* Convierte lo seleccionado en el PDF en texto para copiar. El PDF no guarda sangrías ni renglones vacíos,
   sólo dónde va cada trozo: en el código se reconstruyen a partir de esas posiciones. */
const Copy = (() => {
  const xOf = it => it.transform[4], yOf = it => it.transform[5], hOf = it => Math.hypot(it.transform[2], it.transform[3]) || 10;
  const sameLine = (a, b) => Math.abs(yOf(a) - yOf(b)) < Math.max(hOf(a), hOf(b)) * 0.45;

  /* parts: [{ it, a, z, adv, mono }] en orden; all: todos los textos de la página.
     Devuelve los renglones [{ y, h, mono, cw, x0, whole, parts }]. */
  function layout(parts, all, monoFonts) {
    const lines = []; let L = null;
    for (const p of parts) {
      if (!p.it.str.slice(p.a, p.z).trim() && !p.it.width) continue;
      if (!L || !sameLine(L.ref, p.it)) { L = { ref: p.it, y: yOf(p.it), h: hOf(p.it), parts: [] }; lines.push(L); }
      if (p.it.str.trim() && !L.ref.str.trim()) { L.ref = p.it; L.y = yOf(p.it); L.h = hOf(p.it); }
      L.parts.push(p);
    }
    for (const l of lines) {
      let m = 0, n = 0;
      for (const p of l.parts) { const k = p.it.str.slice(p.a, p.z).replace(/\s/g, '').length; n += k; if (p.mono) m += k; }
      l.mono = n > 0 && m / n > 0.6;
      const ref = l.parts.find(p => p.mono && p.it.str.trim());
      l.cw = l.mono && ref ? ref.adv[ref.it.str.length] / ref.it.str.length : 0;
      // ¿la selección empieza al principio del renglón o a la mitad?
      const starts = all.filter(i => i.str.trim() && sameLine(i, l.ref)).map(i => xOf(i) + lead(i));
      const f = l.parts.find(p => p.it.str.slice(p.a, p.z).trim()); if (!f) { l.x = 0; l.whole = false; continue; }
      const cut = f.it.str.slice(f.a, f.z), skip = cut.length - cut.trimStart().length;
      l.x = xOf(f.it) + f.adv[f.a + skip];
      l.whole = l.x - Math.min(...starts) < (l.cw || l.h * 0.5) * 0.5;
      function lead(i) { const sp = i.str.length - i.str.trimStart().length; return sp ? i.width * sp / i.str.length : 0; }
    }
    return lines.filter(l => l.parts.some(p => p.it.str.slice(p.a, p.z).trim()));
  }

  function lineText(l, x0) {
    let out = '', end = null;
    for (const p of l.parts) {
      let s = p.it.str.slice(p.a, p.z); const x = xOf(p.it) + p.adv[p.a];
      if (!s) continue;
      if (l.mono) {
        // columna según la posición: conserva sangrías y alineación
        const lead = s.length - s.trimStart().length; s = s.slice(lead); if (!s) continue;
        const col = Math.round((xOf(p.it) + p.adv[p.a + lead] - x0) / l.cw);
        if (col > out.length) out += ' '.repeat(Math.min(col - out.length, 200));
        out += s;
      } else {
        if (end !== null && x - end > l.h * 0.15 && !/\s$/.test(out) && !/^\s/.test(s)) out += ' ';
        out += s; end = xOf(p.it) + p.adv[p.z];
      }
    }
    return out.replace(/\s+$/, '');
  }

  function text(pages) {
    const out = [];
    for (const lines of pages) for (let i = 0; i < lines.length;) {
      if (!lines[i].mono) {
        // un espacio grande entre renglones separa párrafos
        const p = lines[i - 1]; if (p && !p.mono && p.y - lines[i].y > p.h * 1.75) out.push('');
        out.push(lineText(lines[i], 0)); i++; continue;
      }
      let j = i; while (j < lines.length && lines[j].mono) j++;
      const blk = lines.slice(i, j), whole = blk.filter(l => l.whole), x0 = Math.min(...(whole.length ? whole : blk).map(l => l.x));
      const gaps = blk.slice(1).map((l, k) => blk[k].y - l.y).filter(g => g > 0);
      const pitch = Math.min(blk[0].h * 1.5, ...gaps), res = [];
      blk.forEach((l, k) => {
        if (k) { const n = Math.round((blk[k - 1].y - l.y) / pitch) - 1; for (let q = 0; q < Math.min(n, 3); q++) res.push(''); }
        res.push(lineText(l, l.whole ? x0 : l.x));
      });
      if (i && out.length && out[out.length - 1] !== '') out.push('');
      out.push(...gutter(res)); if (j < lines.length) out.push('');
      i = j;
    }
    return out.join('\n');
  }

  // quita la columna «12 │» de los listados numerados cuando los números van seguidos
  function gutter(ls) {
    const re = /^\s*(\d+)\s*[│|┃](?: |$)/, hit = ls.map(l => re.exec(l)), n = hit.filter(Boolean);
    const seq = n.length > 1 && n.every((m, i) => !i || +m[1] === +n[i - 1][1] + 1);
    if (!seq) return ls;
    return ls.map((l, i) => hit[i] ? l.slice(hit[i][0].length) : i ? l : l.replace(/^\s*[│|┃] ?/, '')); // el primero puede venir empezado
  }
  return { layout, text, gutter };
})();
if (typeof module !== 'undefined') module.exports = Copy;
