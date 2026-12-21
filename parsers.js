'use strict';
/* Convierte EPUB y PDF a una lista de bloques:
   { k: 'p'|'h'|'code'|'table'|'math'|'img'|'hdr', t: texto, h: HTML de la tabla, src: ruta de la imagen en el EPUB, s: firma (EPUB: etiquetas/clases), p: página (PDF) }
   y una lista de capítulos { title, b: índice del primer bloque }. */

const Parsers = (() => {
  // versión del analizador: los libros importados con una versión anterior se reprocesan solos al abrirlos
  const PARSER_V = 3;
  const norm = s => s.replace(/[­​]/g, '').replace(/\s+/g, ' ').trim();

  // ---------------- EPUB ----------------
  const BLOCK_TAGS = new Set(['p','div','li','dt','dd','blockquote','figure','figcaption','section','article','aside',
    'header','footer','ul','ol','dl','table','pre','h1','h2','h3','h4','h5','h6','caption','nav','main','body','hr','address','details','summary']);
  const SKIP_TAGS = new Set(['script','style','head','svg','img','video','audio','object','iframe','noscript','template']);

  function resolvePath(base, rel) {
    const u = new URL(rel, 'http://x/' + base);
    return decodeURIComponent(u.pathname.slice(1));
  }
  function parseXml(text, type) {
    let doc = new DOMParser().parseFromString(text, type || 'application/xhtml+xml');
    if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(text, 'text/html');
    return doc;
  }
  const byLocal = (root, name) => Array.from(root.getElementsByTagNameNS('*', name));

  function sigOf(el) {
    const parts = [];
    let e = el, n = 0;
    while (e && e.nodeType === 1 && n < 5) {
      const ln = e.localName.toLowerCase();
      if (ln === 'body' || ln === 'html') break;
      let s = ln;
      const dt = e.getAttribute('data-type'); if (dt) s += '[data-type=' + dt + ']';
      const et = e.getAttributeNS && (e.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || e.getAttribute('epub:type'));
      if (et) s += '[epub:type=' + et + ']';
      const cl = e.getAttribute('class'); if (cl) s += '.' + cl.trim().split(/\s+/).join('.');
      parts.push(s); e = e.parentNode; n++;
    }
    return parts.join(' < ');
  }

  function isNoteRef(el) {
    const ln = el.localName.toLowerCase();
    if (el.getAttribute('data-type') === 'noteref') return true;
    const et = el.getAttribute('epub:type') || (el.getAttributeNS && el.getAttributeNS('http://www.idpf.org/2007/ops', 'type'));
    if (et && /noteref/.test(et)) return true;
    if (ln === 'sup' && /^\s*[\d*†‡]+\s*$/.test(el.textContent)) return true;
    return false;
  }

  function textOf(node, out) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) out.push(c.nodeValue);
      else if (c.nodeType === 1) {
        const ln = c.localName.toLowerCase();
        if (SKIP_TAGS.has(ln)) { if (ln === 'img' && c.getAttribute('alt') && false) out.push(c.getAttribute('alt')); continue; }
        if (ln === 'br') { out.push(' '); continue; }
        if (ln === 'math') { out.push(' ' + mathSpoken(c) + ' '); continue; }
        if (isNoteRef(c)) continue;
        if (BLOCK_TAGS.has(ln)) out.push(' ');
        textOf(c, out);
        if (BLOCK_TAGS.has(ln)) out.push(' ');
      }
    }
    return out;
  }
  const textOfEl = el => norm(textOf(el, []).join(''));
  // Igual que textOf, pero conserva el formato en línea (cursiva, negrita, código, sub/superíndice) como HTML limpio.
  // El texto visible es idéntico al que lee la voz, así se puede marcar la frase que suena.
  const escH0 = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const INLINE_FMT = { em: 'em', i: 'em', cite: 'em', dfn: 'em', var: 'em', strong: 'strong', b: 'strong', code: 'code', tt: 'code', kbd: 'code', samp: 'code', sub: 'sub', sup: 'sup' };
  function htmlOf(node, out) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) out.push(escH0(c.nodeValue));
      else if (c.nodeType === 1) {
        const ln = c.localName.toLowerCase();
        if (SKIP_TAGS.has(ln)) continue;
        if (ln === 'br') { out.push(' '); continue; }
        if (ln === 'math') { out.push(' <em>' + escH0(mathSpoken(c)) + '</em> '); continue; }
        if (isNoteRef(c)) continue;
        if (BLOCK_TAGS.has(ln)) out.push(' ');
        let tag = INLINE_FMT[ln];
        if (!tag && ln === 'span') { const cl = c.getAttribute('class') || ''; if (/\b(literal|code|monospace|mono)\b/i.test(cl)) tag = 'code'; else if (/\b(italic|emphasis)\b/i.test(cl)) tag = 'em'; else if (/\b(bold|strong)\b/i.test(cl)) tag = 'strong'; }
        if (tag) out.push('<' + tag + '>');
        htmlOf(c, out);
        if (tag) out.push('</' + tag + '>');
        if (BLOCK_TAGS.has(ln)) out.push(' ');
      }
    }
    return out;
  }
  const FMT_RE = /<(em|strong|code|sub|sup)>/;
  const htmlNorm = h => h.replace(/\s+/g, ' ').trim();
  // Fórmulas MathML: las cortas se leen con su texto alternativo; las largas se remiten al libro
  function mathSpoken(m) {
    let alt = norm(m.getAttribute('alttext') || '');
    alt = norm(alt.replace(/\b(bold|upper|italic|normal)\s+/gi, '').replace(/\bSubscript\b/g, 'sub').replace(/\bSuperscript\b/g, 'to the').replace(/\bBaseline\b/g, ''));
    if (alt && alt.length <= 45 && !/Start|End|Underscript|Overscript|Modifying|With|overTilde|overbar/.test(alt)) return alt;
    return 'see formula in book';
  }

  function hasBlockDesc(el) {
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      const ln = c.localName.toLowerCase();
      if (imgSrc(c)) return true;
      if (BLOCK_TAGS.has(ln) || (ln === 'math' && c.getAttribute('display') === 'block')) return true;
      if (!SKIP_TAGS.has(ln) && c.firstElementChild && hasBlockDesc(c)) return true;
    }
    return false;
  }

  // imágenes (gráficos, figuras): se muestran en pantalla pero la voz no las lee
  let curHref = '';
  function imgSrc(el) {
    const ln = el.localName.toLowerCase();
    let src = '';
    if (ln === 'img') src = el.getAttribute('src') || '';
    else if (ln === 'svg') { const im = byLocal(el, 'image')[0]; if (im) src = im.getAttribute('xlink:href') || im.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || im.getAttribute('href') || ''; }
    if (!src || /^data:|^https?:/i.test(src)) return '';
    try { return resolvePath(curHref, src); } catch (e) { return ''; }
  }
  // tabla: se guarda una copia limpia (sólo filas, celdas y texto) para mostrarla
  const TBL_TAGS = new Set(['table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td']);
  const escH = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  function tableHtml(el) {
    const ln = el.localName.toLowerCase();
    if (ln === 'th' || ln === 'td' || ln === 'caption') {
      const span = ['colspan', 'rowspan'].map(a => { const v = parseInt(el.getAttribute(a), 10); return v > 1 && v < 100 ? ` ${a}="${v}"` : ''; }).join('');
      return `<${ln}${span}>${escH(textOfEl(el))}</${ln}>`;
    }
    let inner = '';
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      const cl = c.localName.toLowerCase();
      inner += TBL_TAGS.has(cl) && cl !== 'table' ? tableHtml(c) : (cl === 'table' ? '' : (c.firstElementChild ? tableHtml(c) : ''));
    }
    return TBL_TAGS.has(ln) ? `<${ln}>${inner}</${ln}>` : inner;
  }
  function walk(el, blocks, chapterIdx) {
    const ln = el.localName.toLowerCase();
    const isrc = imgSrc(el);
    if (isrc) { blocks.push({ k: 'img', t: norm(el.getAttribute('alt') || '') || 'image', src: isrc, s: sigOf(el), c: chapterIdx }); return; }
    if (SKIP_TAGS.has(ln)) return;
    const push = (k, t, sigEl, h) => { if (t) { const b = { k, t, s: sigOf(sigEl || el), c: chapterIdx }; if (h && FMT_RE.test(h)) b.h = htmlNorm(h); blocks.push(b); } };
    if (ln === 'pre') { push('code', el.textContent.replace(/\s+$/,'')); return; }
    if (el.getAttribute('data-type') === 'equation' || (ln === 'math' && el.getAttribute('display') === 'block')) {
      const alts = Array.from(ln === 'math' ? [el] : el.getElementsByTagNameNS('*', 'math')).map(m => m.getAttribute('alttext') || '').filter(Boolean);
      push('math', norm(alts.join(' ; ')) || 'equation'); return;
    }
    if (ln === 'table') { const t = textOfEl(el); if (t) blocks.push({ k: 'table', t, h: tableHtml(el), s: sigOf(el), c: chapterIdx }); return; }
    if (/^h[1-6]$/.test(ln)) {
      // el pie de una figura (O'Reilly lo pone en <h6> dentro de <figure>) no es un título de sección
      let f = el.parentNode, inFig = false;
      for (let n = 0; f && f.nodeType === 1 && n < 3; n++, f = f.parentNode) if (f.localName.toLowerCase() === 'figure' || /\bfigure\b/.test(f.getAttribute('class') || '')) { inFig = true; break; }
      push(inFig ? 'cap' : 'h', textOfEl(el), null, inFig ? htmlOf(el, []).join('') : ''); return;
    }
    if (ln === 'figcaption') { push('cap', textOfEl(el), null, htmlOf(el, []).join('')); return; }
    if (!hasBlockDesc(el)) { push('p', textOfEl(el), null, htmlOf(el, []).join('')); return; }
    // contenido mixto: agrupa nodos en línea consecutivos como un párrafo
    let run = [], hrun = [];
    const flush = () => { const t = norm(run.join('')), h = hrun.join(''); run = []; hrun = []; push('p', t, null, h); };
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) { run.push(c.nodeValue); hrun.push(escH0(c.nodeValue)); continue; }
      if (c.nodeType !== 1) continue;
      const cl = c.localName.toLowerCase();
      if (imgSrc(c)) { flush(); walk(c, blocks, chapterIdx); continue; }
      if (SKIP_TAGS.has(cl)) continue;
      if (BLOCK_TAGS.has(cl) || hasBlockDesc(c)) { flush(); walk(c, blocks, chapterIdx); }
      else if (cl === 'br') { run.push(' '); hrun.push(' '); }
      else if (cl === 'math') { if (c.getAttribute('display') === 'block') { flush(); walk(c, blocks, chapterIdx); } else { const m = mathSpoken(c); run.push(' ' + m + ' '); hrun.push(' <em>' + escH0(m) + '</em> '); } }
      else if (!isNoteRef(c)) { run.push(textOf(c, []).join('')); const w = document.createElement('div'); w.appendChild(c.cloneNode(true)); hrun.push(htmlOf(w, []).join('')); }
    }
    flush();
  }

  async function parseEpub(buf, onProgress) {
    const zip = await JSZip.loadAsync(buf);
    const readText = async p => { const f = zip.file(p); return f ? f.async('string') : null; };
    const container = parseXml(await readText('META-INF/container.xml'), 'application/xml');
    const opfPath = byLocal(container, 'rootfile')[0].getAttribute('full-path');
    const opf = parseXml(await readText(opfPath), 'application/xml');
    const title = norm((byLocal(opf, 'title')[0] || {}).textContent || '') || 'Sin título';
    const lang = norm((byLocal(opf, 'language')[0] || {}).textContent || '') || 'en';
    const manifest = {};
    for (const it of byLocal(opf, 'item')) manifest[it.getAttribute('id')] = {
      href: resolvePath(opfPath, it.getAttribute('href')), type: it.getAttribute('media-type'), props: it.getAttribute('properties') || '' };
    const spineEl = byLocal(opf, 'spine')[0];
    const spine = byLocal(opf, 'itemref').filter(r => r.getAttribute('linear') !== 'no').map(r => manifest[r.getAttribute('idref')]).filter(Boolean);

    // tabla de contenidos: href -> título
    const toc = {};
    try {
      const navItem = Object.values(manifest).find(m => /\bnav\b/.test(m.props));
      if (navItem) {
        const nav = parseXml(await readText(navItem.href));
        const navs = byLocal(nav, 'nav');
        const tocNav = navs.find(n => /toc/.test(n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops','type') || '')) || navs[0];
        if (tocNav) for (const a of byLocal(tocNav, 'a')) {
          const h = a.getAttribute('href'); if (!h) continue;
          const p = resolvePath(navItem.href, h.split('#')[0]);
          if (!toc[p]) toc[p] = norm(a.textContent);
        }
      }
      const ncxId = spineEl && spineEl.getAttribute('toc');
      if (ncxId && manifest[ncxId] && !Object.keys(toc).length) {
        const ncx = parseXml(await readText(manifest[ncxId].href), 'application/xml');
        for (const np of byLocal(ncx, 'navPoint')) {
          const src = byLocal(np, 'content')[0]; const lab = byLocal(np, 'text')[0];
          if (!src || !lab) continue;
          const p = resolvePath(manifest[ncxId].href, src.getAttribute('src').split('#')[0]);
          if (!toc[p]) toc[p] = norm(lab.textContent);
        }
      }
    } catch (e) { console.warn('TOC', e); }

    const blocks = [], chapters = [];
    for (let i = 0; i < spine.length; i++) {
      const item = spine[i];
      if (!/html|xml/.test(item.type || 'html')) continue;
      const txt = await readText(item.href); if (!txt) continue;
      const doc = parseXml(txt);
      const body = doc.body || byLocal(doc, 'body')[0]; if (!body) continue;
      const start = blocks.length;
      curHref = item.href;
      walk(body, blocks, chapters.length);
      if (blocks.length > start) {
        const firstH = blocks.slice(start, start + 5).find(b => b.k === 'h');
        chapters.push({ title: toc[item.href] || (firstH && firstH.t) || ('Sección ' + (chapters.length + 1)), b: start });
      }
      if (onProgress) onProgress((i + 1) / spine.length);
      if (i % 3 === 0) await new Promise(r => setTimeout(r, 0));
    }
    return { title, lang, blocks, chapters, pv: PARSER_V };
  }

  // ---------------- PDF ----------------
  const MONO_RE = /mono|courier|consol|menlo|code|typewriter|inconsolata|fixed|lucidaconsole|sourcecodepro/i;

  async function parsePdf(buf, onProgress, fileName) {
    const pdfjs = await import('./lib/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('./lib/pdf.worker.min.mjs', document.baseURI).href;
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
    let title = '';
    try { const md = await doc.getMetadata(); title = norm((md.info && md.info.Title) || ''); } catch (e) {}
    if (!title || /^untitled|^microsoft word/i.test(title)) title = (fileName || 'Documento').replace(/\.pdf$/i, '');

    const fontMono = {}; // fontName -> bool
    const blocks = [], pageStart = [];
    let cur = null, prevLine = null;
    const deferred = [];
    const close = () => { if (cur) { cur.t = cur.k === 'code' ? cur.t.replace(/\s+$/,'') : norm(cur.t); if (cur.t) blocks.push(cur); } cur = null; while (deferred.length) blocks.push(deferred.shift()); };

    for (let pn = 1; pn <= doc.numPages; pn++) {
      const page = await doc.getPage(pn);
      const vp = page.getViewport({ scale: 1 });
      const H = vp.height;
      const tc = await page.getTextContent();
      // averiguar fuentes desconocidas (nombre real) sólo cuando haga falta
      const unknown = tc.items.some(it => it.fontName && !(it.fontName in fontMono));
      if (unknown) {
        try { await page.getOperatorList(); } catch (e) {}
        for (const it of tc.items) {
          if (!it.fontName || it.fontName in fontMono) continue;
          let name = '';
          try { name = (page.commonObjs.get(it.fontName) || {}).name || ''; } catch (e) {}
          const fam = (tc.styles[it.fontName] || {}).fontFamily || '';
          fontMono[it.fontName] = fam === 'monospace' || MONO_RE.test(name);
        }
      }
      // agrupar en líneas
      const lines = [];
      let L = null;
      for (const it of tc.items) {
        if (it.str === undefined) continue;
        const t = it.transform, y = t[5], x = t[4], h = Math.hypot(t[2], t[3]) || 10;
        if (!L || Math.abs(y - L.y) > h * 0.5) {
          if (L) lines.push(L);
          L = { y, x, h, xEnd: x, text: '', mono: 0, chars: 0 };
        } else if (it.str && L.text && x - L.xEnd > h * 0.15 && !/\s$/.test(L.text) && !/^\s/.test(it.str)) L.text += ' ';
        if (it.str) {
          L.text += it.str;
          const n = it.str.replace(/\s/g, '').length;
          L.chars += n; if (fontMono[it.fontName]) L.mono += n;
          L.xEnd = Math.max(L.xEnd, x + (it.width || 0));
          L.h = Math.max(L.h, h); L.x = Math.min(L.x, x);
        }
      }
      if (L) lines.push(L);
      const body = lines.filter(l => l.text.trim());
      if (!body.length) { pageStart.push(blocks.length); continue; }
      const hs = body.filter(l => l.mono < l.chars / 2).map(l => l.h).sort((a, b) => a - b);
      const bodyH = hs.length ? hs[Math.floor(hs.length / 2)] : 10;
      const minX = Math.min(...body.map(l => l.x));
      const maxW = Math.max(...body.map(l => l.xEnd - l.x));

      pageStart.push(blocks.length + (cur ? 1 : 0));
      body.forEach((l, idx) => {
        const text = l.text.replace(/\s+$/, '');
        const short = text.trim().length < 110;
        const inMargin = l.y > H * 0.935 || l.y < H * 0.065;
        const pageNumLike = /^\s*\d+\s*$/.test(text) || /^\s*\d+\s*\|/.test(text) || /\|\s*\d+\s*$/.test(text);
        let k;
        const edge = idx < 2 || idx > body.length - 3;
        const nb = idx < 2 ? body[idx + 1] : body[idx - 1];
        const isolated = !nb || Math.abs(nb.y - l.y) > Math.max(l.h, nb.h) * 2.2;
        if (short && edge && (pageNumLike || (inMargin && isolated && !/[.!?,;:]\s*$/.test(text)))) k = 'hdr';
        else if (l.chars && l.mono / l.chars > 0.6) k = 'code';
        else if (l.h > bodyH * 1.25 && short) k = 'h';
        else k = 'p';

        if (k === 'hdr') { deferred.push({ k: 'hdr', t: norm(text), p: pn }); return; }
        let cont = false;
        if (cur && cur.k === k && prevLine) {
          const samePage = prevLine.pn === pn;
          const gap = samePage ? prevLine.y - l.y : 0;
          const prevEnd = /[.!?:”"]\s*$/.test(cur.t);
          if (k === 'code') cont = !samePage || (gap > 0 && gap < l.h * 2.6);
          else if (k === 'h') cont = samePage && gap > 0 && gap < l.h * 1.6;
          else if (!samePage) cont = !prevEnd;
          else {
            const bigGap = gap > Math.max(l.h, prevLine.h) * 1.75 || gap < 0;
            const indent = l.x > minX + bodyH * 1.2 && prevEnd;
            const prevShort = (prevLine.xEnd - prevLine.x) < maxW * 0.75 && prevEnd;
            cont = !bigGap && !indent && !prevShort;
          }
        }
        if (cont) {
          if (k === 'code') cur.t += '\n' + text;
          else if (/[­‐\u0002-]$/.test(cur.t) && /^[a-záéíóúñ]/.test(text.trim())) cur.t = cur.t.replace(/[­‐\u0002-]$/, '') + text.trim();
          else cur.t += ' ' + text.trim();
        } else {
          close();
          cur = { k, t: k === 'code' ? text : text.trim(), p: pn };
        }
        prevLine = { y: l.y, h: l.h, x: l.x, xEnd: l.xEnd, pn };
      });
      if (onProgress) onProgress(pn / doc.numPages);
      page.cleanup();
      if (pn % 5 === 0) await new Promise(r => setTimeout(r, 0));
    }
    close();
    for (const b of blocks) b.t = b.t.replace(/\u0002/g, '-');

    // capítulos: marcadores del PDF, si no títulos grandes, si no cada 20 páginas
    const firstBlockOfPage = p => { const i = blocks.findIndex(b => b.p >= p); return i < 0 ? blocks.length - 1 : i; };
    let chapters = [];
    try {
      let outline = await doc.getOutline();
      if (outline && outline.length === 1 && outline[0].items && outline[0].items.length) outline = outline[0].items;
      for (const o of outline || []) {
        let dest = o.dest;
        if (typeof dest === 'string') dest = await doc.getDestination(dest);
        if (!Array.isArray(dest)) continue;
        const idx = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
        chapters.push({ title: norm(o.title) || ('Página ' + (idx + 1)), b: firstBlockOfPage(idx + 1) });
      }
    } catch (e) { console.warn('outline', e); }
    if (chapters.length < 2) {
      chapters = [];
      blocks.forEach((b, i) => { if (b.k === 'h' && b.t.length > 2) chapters.push({ title: b.t, b: i }); });
      if (chapters.length < 2 || chapters.length > 300) {
        chapters = [];
        for (let p = 1; p <= doc.numPages; p += 20) chapters.push({ title: 'Páginas ' + p + '–' + Math.min(p + 19, doc.numPages), b: firstBlockOfPage(p) });
      }
    }
    chapters = chapters.filter((c, i, a) => i === 0 || c.b > a[i - 1].b || c.title !== a[i - 1].title).sort((a, b) => a.b - b.b);
    if (!chapters.length || chapters[0].b > 0) chapters.unshift({ title: 'Inicio', b: 0 });

    const sample = blocks.slice(0, 400).map(b => b.t).join(' ').toLowerCase();
    const en = (sample.match(/\b(the|and|of|is|with)\b/g) || []).length;
    const es = (sample.match(/\b(el|la|los|las|de|que|con|es)\b/g) || []).length;
    return { title, lang: es > en ? 'es' : 'en', blocks, chapters };
  }

  // ---------------- Portadas ----------------
  async function thumb(src) {
    // src: Blob o canvas; devuelve una miniatura JPEG (data URL) de ~240 px de ancho
    let img = src;
    if (src instanceof Blob) img = await createImageBitmap(src);
    const w = 240, h = Math.round(w * (img.height / img.width)) || 340;
    const c = document.createElement('canvas'); c.width = w; c.height = Math.min(h, 480);
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.8);
  }
  async function coverEpub(buf) {
    const zip = await JSZip.loadAsync(buf);
    const container = parseXml(await zip.file('META-INF/container.xml').async('string'), 'application/xml');
    const opfPath = byLocal(container, 'rootfile')[0].getAttribute('full-path');
    const opf = parseXml(await zip.file(opfPath).async('string'), 'application/xml');
    const items = byLocal(opf, 'item');
    const metaCover = byLocal(opf, 'meta').find(m => m.getAttribute('name') === 'cover');
    let it = items.find(i => /cover-image/.test(i.getAttribute('properties') || ''))
      || (metaCover && items.find(i => i.getAttribute('id') === metaCover.getAttribute('content')))
      || items.find(i => /cover/i.test(i.getAttribute('id') + ' ' + i.getAttribute('href')) && /^image\//.test(i.getAttribute('media-type') || ''));
    if (!it || !/^image\//.test(it.getAttribute('media-type') || '')) return null;
    const f = zip.file(resolvePath(opfPath, it.getAttribute('href'))); if (!f) return null;
    const blob = new Blob([await f.async('arraybuffer')], { type: it.getAttribute('media-type') });
    return thumb(blob);
  }
  async function coverPdf(buf) {
    const pdfjs = await import('./lib/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('./lib/pdf.worker.min.mjs', document.baseURI).href;
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
    const page = await doc.getPage(1);
    const vp0 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 240 / vp0.width });
    const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    doc.destroy();
    return thumb(c);
  }

  return { parseEpub, parsePdf, coverEpub, coverPdf, norm, PARSER_V };
})();
