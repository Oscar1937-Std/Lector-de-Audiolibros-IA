'use strict';
/* Voz neuronal Piper dentro del navegador: texto -> fonemas (espeak-ng wasm) -> ONNX -> WAV.
   Los modelos de voz se descargan una vez desde Hugging Face y se guardan en la caché del navegador. */
importScripts('lib/ort/ort.wasm.min.js', 'lib/piper/piper_phonemize.js');
const THREADS = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
ort.env.wasm.numThreads = THREADS;
ort.env.wasm.wasmPaths = new URL('lib/ort/', self.location).href;

let VOICE_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/';
const CACHE = 'lector-voces-v1';
const voices = {};      // id -> Promise<{session, config}>
let phon = null;        // Promise<{wasm, data}>

function voiceUrl(id) {
  const parts = id.split('-');              // en_US-lessac-medium
  const loc = parts[0], quality = parts[parts.length - 1], name = parts.slice(1, -1).join('-');
  return `${VOICE_BASE}${loc.split('_')[0]}/${loc}/${name}/${quality}/${id}.onnx`;
}

async function cachedFetch(url, onProgress) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok) throw new Error('No se pudo descargar la voz (HTTP ' + res.status + ')');
  const total = +res.headers.get('Content-Length') || 0;
  const reader = res.body.getReader();
  const chunks = []; let loaded = 0, last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); loaded += value.length;
    if (onProgress && Date.now() - last > 250) { last = Date.now(); onProgress(loaded, total); }
  }
  const buf = new Uint8Array(loaded); let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  try { await cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } })); } catch (e) { /* sin espacio: se usará igual */ }
  if (onProgress) onProgress(loaded, loaded);
  return buf.buffer;
}

function loadVoice(id) {
  if (!voices[id]) voices[id] = (async () => {
    const url = voiceUrl(id);
    const config = JSON.parse(new TextDecoder().decode(await cachedFetch(url + '.json')));
    const model = await cachedFetch(url, (loaded, total) => postMessage({ type: 'progress', voice: id, loaded, total }));
    const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
    return { session, config };
  })().catch(e => { delete voices[id]; throw e; });
  return voices[id];
}

function loadPhonemizer() {
  if (!phon) phon = (async () => {
    const [wasm, data] = await Promise.all(['lib/piper/piper_phonemize.wasm', 'lib/piper/piper_phonemize.data']
      .map(f => fetch(f).then(r => { if (!r.ok) throw new Error('Falta ' + f); return r.arrayBuffer(); })));
    return { wasm, data };
  })().catch(e => { phon = null; throw e; });
  return phon;
}

let phonMod = null, phonOut = null;
async function phonemize(text, espeakVoice) {
  const { wasm, data } = await loadPhonemizer();
  // un solo módulo reutilizado: crear uno por frase cuesta tiempo
  if (!phonMod) phonMod = await createPiperPhonemize({
    wasmBinary: wasm,
    getPreloadedPackage: () => data,
    print: line => { try { const j = JSON.parse(line); if (j.phoneme_ids) phonOut = j.phoneme_ids; } catch (e) {} },
    printErr: () => {},
    locateFile: u => u,
  });
  phonOut = null;
  try { phonMod.callMain(['-l', espeakVoice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']); }
  catch (e) { phonMod = null; throw e; }
  if (!phonOut) { phonMod = null; throw new Error('No se pudieron obtener los fonemas'); }
  return phonOut;
}

function wav(pcm, sampleRate) {
  const n = pcm.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0, p = 44; i < n; i++, p += 2) { const s = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(p, s < 0 ? s * 32768 : s * 32767, true); }
  return buf;
}

async function synth(text, voiceId) {
  const { session, config } = await loadVoice(voiceId);
  let ids = await phonemize(text, config.espeak.voice);
  // Las voces Piper empiezan cada audio con una pequeña toma de aire que se "come" una vocal corta inicial
  // (p. ej. la «A» de «A binary executable»). En esos casos se añade una pausa breve antes de la primera palabra.
  const lead = /^\W*(a|an|i|o|e|y|u|á|é|ó)\b/i.test(text.trim());
  if (lead) {
    const map = config.phoneme_id_map || {}, pid = k => (map[k] && map[k][0] != null ? map[k][0] : null);
    const comma = pid(',') ?? 8, space = pid(' ') ?? 3, pad = pid('_') ?? 0, bos = pid('^') ?? 1;
    const at = ids[0] === bos ? (ids[1] === pad ? 2 : 1) : 0;
    ids = ids.slice(0, at).concat([comma, pad, space, pad], ids.slice(at));
  }
  const inf = config.inference || {};
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, inf.length_scale ?? 1, inf.noise_w ?? 0.8]), [3]),
  };
  if (config.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
  const out = await session.run(feeds);
  const pcm = (out.output || Object.values(out)[0]).data;
  // pequeño silencio al final para que las frases no se peguen
  // y unos milisegundos de silencio al principio para que el reproductor no recorte el arranque
  const sr = config.audio.sample_rate, pad = Math.round(sr * 0.04), head = lead ? Math.round(sr * 0.06) : 0;
  const full = new Float32Array(head + pcm.length + pad); full.set(pcm, head);
  return { buf: wav(full, sr), seconds: full.length / sr };
}

let queue = Promise.resolve();
onmessage = e => {
  const m = e.data;
  if (m.type === 'base') { VOICE_BASE = m.base; return; }
  queue = queue.then(async () => {
    try {
      if (m.type === 'load') { await loadVoice(m.voice); await loadPhonemizer(); postMessage({ type: 'done', id: m.id }); }
      else if (m.type === 'synth') { const t0 = Date.now(); const r = await synth(m.text, m.voice); postMessage({ type: 'done', id: m.id, wav: r.buf, ms: Date.now() - t0, seconds: r.seconds, threads: THREADS }, [r.buf]); }
    } catch (err) { postMessage({ type: 'done', id: m.id, error: String(err && err.message || err) }); }
  });
};
