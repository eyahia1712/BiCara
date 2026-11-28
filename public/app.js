// BiCara browser app.
// Left: camera -> MediaPipe hand landmarks -> on-device-trained KNN -> sign tokens -> Agora agent speaks.
// Right: hearing person speaks (any language) -> Agora ASR+LLM -> {GLOSS} -> sign cards + ESP-Mosaico screen.
import { FilesetResolver, HandLandmarker } from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
import { DEFAULT_SIGNS, HINTS } from './signs.js';

const $ = (id) => document.getElementById(id);
const AgoraRTC = window.AgoraRTC;

// ---------------------------------------------------------------- state
const state = {
  langs: {}, agoraConfigured: false, session: null, client: null, micTrack: null, agentAudio: null,
  signs: [], samples: {}, thumbs: {},            // training data
  tokens: [], lastSpoken: '', lastGloss: '',
  pred: { label: null, streak: 0, committed: null }, lastTokenAt: 0,
  camSource: 'device', landmarker: null, running: false,
  recording: null,                                   // {label, until, count}
};

// ---------------------------------------------------------------- helpers
const log = (who, text) => {
  const li = document.createElement('li');
  li.innerHTML = `<span>${new Date().toLocaleTimeString()} · ${who}</span>`;
  li.append(document.createTextNode(text));
  $('log').prepend(li);
};
const msg = (t) => { $('bar-msg').textContent = t || ''; };
async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const pill = (id, text, cls) => { const p = $(id); p.textContent = text; p.className = 'pill ' + (cls || ''); };

// ---------------------------------------------------------------- training data
function loadModel() {
  try {
    const saved = JSON.parse(localStorage.getItem('bicara-model') || 'null');
    if (saved) Object.assign(state, { signs: saved.signs, samples: saved.samples, thumbs: saved.thumbs || {} });
  } catch {}
  if (!state.signs.length) state.signs = [...DEFAULT_SIGNS];
}
async function loadServerModel() {
  try {
    const m = await api('/api/model');
    if (m?.signs?.length && !Object.keys(state.samples).length) {
      Object.assign(state, { signs: m.signs, samples: m.samples || {}, thumbs: m.thumbs || {} });
      renderSigns();
    }
  } catch {}
}
function persist() {
  try { localStorage.setItem('bicara-model', JSON.stringify({ signs: state.signs, samples: state.samples, thumbs: state.thumbs })); } catch {}
}
function renderSigns() {
  const list = $('sign-list'); list.innerHTML = '';
  let trained = 0;
  for (const s of state.signs) {
    const n = state.samples[s]?.length || 0; if (n) trained++;
    const el = document.createElement('div'); el.className = 'sign';
    const img = state.thumbs[s] ? `<img src="${state.thumbs[s]}" alt="">` : `<div class="ph">✋</div>`;
    const rec = state.recording?.label === s;
    el.innerHTML = `${img}<div class="meta"><b>${s}</b><span class="muted">${rec ? 'recording…' : n + ' samples'}</span></div>`;
    const b = document.createElement('button'); b.textContent = rec ? '●' : 'Record'; if (rec) b.className = 'rec';
    b.onclick = () => startRecording(s);
    const x = document.createElement('button'); x.textContent = '✕'; x.title = 'Clear samples';
    x.onclick = () => { delete state.samples[s]; delete state.thumbs[s]; persist(); renderSigns(); };
    el.append(b, x); list.append(el);
  }
  $('train-sum').textContent = `(${trained}/${state.signs.length} trained)`;
}
function startRecording(label) {
  if (state.recording) return;
  let countdown = 2;
  msg(`Get ready to sign ${label}… ${countdown}`);
  const t = setInterval(() => {
    countdown--;
    if (countdown > 0) return msg(`Get ready to sign ${label}… ${countdown}`);
    clearInterval(t);
    state.recording = { label, until: performance.now() + 3000, count: 0, thumbTaken: false };
    msg(`Recording ${label}…`); renderSigns();
  }, 700);
}

// ---------------------------------------------------------------- features + KNN
function handFeatures(lm) {
  const w = lm[0]; let scale = 1e-6;
  for (const p of lm) scale = Math.max(scale, Math.hypot(p.x - w.x, p.y - w.y));
  const out = [];
  for (const p of lm) out.push((p.x - w.x) / scale, (p.y - w.y) / scale, (p.z - w.z) / scale);
  return out;
}
function features(result) {
  if (!result?.landmarks?.length) return null;
  // Slot 0 = signer's dominant (first detected right), slot 1 = other hand; zeros when absent.
  const hands = result.landmarks.map((lm, i) => ({ lm, side: result.handedness?.[i]?.[0]?.categoryName || 'Right' }));
  hands.sort((a, b) => (a.side === 'Right' ? -1 : 1) - (b.side === 'Right' ? -1 : 1));
  const f0 = handFeatures(hands[0].lm);
  const f1 = hands[1] ? handFeatures(hands[1].lm) : new Array(63).fill(0);
  // Coarse position of the main hand in the frame helps tell e.g. HELLO (forehead) from others.
  const c = hands[0].lm[0];
  return [...f0, ...f1, c.x * 2, c.y * 2, hands.length === 2 ? 1 : 0];
}
function classify(f) {
  const scored = [];
  for (const [label, arr] of Object.entries(state.samples)) {
    for (const s of arr) {
      let d = 0; for (let i = 0; i < f.length; i++) { const k = f[i] - s[i]; d += k * k; }
      scored.push([Math.sqrt(d), label]);
    }
  }
  if (scored.length < 5) return null;
  scored.sort((a, b) => a[0] - b[0]);
  const K = 7, votes = {};
  for (const [d, l] of scored.slice(0, K)) votes[l] = (votes[l] || 0) + 1 / (d + 1e-3);
  const [label, v] = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
  const total = Object.values(votes).reduce((a, b) => a + b, 0);
  const conf = v / total;
  if (scored[0][0] > 4.5) return { label: null, conf: 0 }; // far from everything = unknown
  return { label, conf };
}

// ---------------------------------------------------------------- camera + landmarks
const canvas = $('cam-canvas'), ctx = canvas.getContext('2d');
async function initLandmarker() {
  const fileset = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm');
  state.landmarker = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
      delegate: 'GPU',
    },
    runningMode: 'VIDEO', numHands: 2, minHandDetectionConfidence: 0.5, minTrackingConfidence: 0.5,
  });
}
async function setCamera(source) {
  state.camSource = source;
  const img = $('cam-img'), video = $('cam-video');
  if (video.srcObject) { video.srcObject.getTracks().forEach((t) => t.stop()); video.srcObject = null; }
  img.removeAttribute('src');
  if (source === 'webcam') {
    video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
    await video.play();
    pill('pill-cam', 'Camera: laptop webcam', 'warn');
  } else {
    img.src = '/api/device/camera.mjpg?t=' + Date.now();
    pill('pill-cam', 'Camera: Mosaico (connecting…)', 'warn');
  }
}
function currentFrameSource() {
  if (state.camSource === 'webcam') { const v = $('cam-video'); return v.readyState >= 2 ? v : null; }
  const i = $('cam-img'); return i.complete && i.naturalWidth ? i : null;
}
const BONES = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],[9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
let lastTs = 0, camFrames = 0;
function loop() {
  requestAnimationFrame(loop);
  const src = currentFrameSource();
  if (!src || !state.landmarker) return;
  const sw = src.videoWidth || src.naturalWidth, sh = src.videoHeight || src.naturalHeight;
  const rot = Number($('sel-rot').value) || 0, swap = rot === 90 || rot === 270;
  const scale = Math.min(1, 720 / Math.max(sw, sh));          // keep hand tracking fast
  const w = Math.round((swap ? sh : sw) * scale), h = Math.round((swap ? sw : sh) * scale);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ctx.save(); ctx.translate(w / 2, h / 2); ctx.scale(-1, 1); ctx.rotate((rot * Math.PI) / 180); // mirror + rotate
  ctx.drawImage(src, (-sw * scale) / 2, (-sh * scale) / 2, sw * scale, sh * scale); ctx.restore();
  const ts = Math.max(performance.now(), lastTs + 1); lastTs = ts;
  let result;
  try { result = state.landmarker.detectForVideo(canvas, ts); } catch { return; }
  camFrames++;
  if (state.camSource === 'device' && camFrames % 30 === 1) pill('pill-cam', 'Camera: Mosaico live', 'on');
  for (const lm of result.landmarks || []) {
    ctx.strokeStyle = '#3cc2b5'; ctx.lineWidth = 3;
    for (const [a, b] of BONES) { ctx.beginPath(); ctx.moveTo(lm[a].x * w, lm[a].y * h); ctx.lineTo(lm[b].x * w, lm[b].y * h); ctx.stroke(); }
    ctx.fillStyle = '#ff4c01';
    for (const p of lm) { ctx.beginPath(); ctx.arc(p.x * w, p.y * h, 4, 0, 7); ctx.fill(); }
  }
  const f = features(result);
  handleFrame(f);
}

function handleFrame(f) {
  const now = performance.now();
  // Recording mode: collect samples.
  if (state.recording) {
    const r = state.recording;
    if (f) {
      (state.samples[r.label] ||= []).push(f.map((x) => Math.round(x * 1000) / 1000)); r.count++;
      if (!r.thumbTaken && now > r.until - 1500) { state.thumbs[r.label] = thumb(); r.thumbTaken = true; }
    }
    if (now > r.until) { state.recording = null; persist(); renderSigns(); msg(`Saved ${r.count} samples for ${r.label}`); }
    return;
  }
  // Recognition mode.
  if (!f) { setPred(null, 0); state.pred = { label: null, streak: 0, committed: null }; maybeAutoSpeak(now); return; }
  const c = classify(f);
  if (!c?.label) { setPred('…', 0); return; }
  setPred(c.label, c.conf);
  const p = state.pred;
  if (c.label === p.label && c.conf > 0.6) p.streak++; else { p.label = c.label; p.streak = 1; }
  if (p.streak >= (state.camSource === 'device' ? 5 : 10) && p.committed !== c.label) {
    p.committed = c.label; addToken(c.label);
  }
}
function setPred(label, conf) {
  $('pred').textContent = label || '—';
  $('conf-bar').style.width = Math.round((conf || 0) * 100) + '%';
}
function thumb() {
  const t = document.createElement('canvas'); t.width = 160; t.height = 120;
  t.getContext('2d').drawImage(canvas, 0, 0, 160, 120);
  return t.toDataURL('image/jpeg', 0.7);
}

// ---------------------------------------------------------------- sentence + speaking
function renderTokens() {
  const el = $('tokens'); el.innerHTML = '';
  if (!state.tokens.length) { el.innerHTML = '<span class="muted">Signs you make appear here…</span>'; return; }
  for (const t of state.tokens) { const s = document.createElement('span'); s.className = 'tok'; s.textContent = t; el.append(s); }
}
function addToken(label) {
  if (state.tokens[state.tokens.length - 1] === label) return;
  state.tokens.push(label); state.lastTokenAt = performance.now(); renderTokens();
  api('/api/device/buzz', { ms: 60 }).catch(() => {});
}
function maybeAutoSpeak(now) {
  if ($('chk-auto').checked && state.tokens.length && now - state.lastTokenAt > 2200) speakTokens();
}
async function speakTokens() {
  if (!state.tokens.length) return;
  const gloss = state.tokens.join(' ').replace(/-/g, ' ');
  state.tokens = []; renderTokens();
  const lang = $('sel-lang').value;
  log('Signer', gloss);
  if (state.session) {
    try { await api('/api/sign-to-voice', { gloss, lang }); msg(`Speaking in ${state.langs[lang]}…`); return; }
    catch (e) { msg('Agora: ' + e.message); }
  }
  // Offline fallback so the demo never goes silent.
  const u = new SpeechSynthesisUtterance(gloss.toLowerCase());
  u.lang = { en: 'en-US', ms: 'ms-MY', zh: 'zh-CN', ta: 'ta-IN', ar: 'ar-SA', hi: 'hi-IN', id: 'id-ID', ja: 'ja-JP', es: 'es-ES' }[lang] || 'en-US';
  speechSynthesis.speak(u);
}

// ---------------------------------------------------------------- voice -> sign output
function glossToCards(gloss) {
  const words = gloss.replace(/[{}]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const cards = [];
  for (const raw of words) {
    const w = raw.toUpperCase().replace(/[^A-Z0-9\-]/g, '');
    if (!w) continue;
    if (w.startsWith('FS-')) { cards.push({ word: w.slice(3), fs: true }); continue; }
    const known = state.signs.find((s) => s === w || s.replace(/-/g, '') === w.replace(/-/g, ''));
    cards.push({ word: known || w, fs: !known && !HINTS[w], thumb: known ? state.thumbs[known] : null });
  }
  return cards;
}
let playTimer = null;
function showSigns(gloss, caption, from) {
  state.lastGloss = gloss;
  const cards = glossToCards(gloss);
  const out = $('sign-out'); out.innerHTML = '';
  const els = cards.map((c) => {
    const el = document.createElement('div'); el.className = 'card' + (c.fs ? ' fs' : '');
    const visual = c.thumb ? `<img src="${c.thumb}" alt="">` : `<div class="ph">${c.fs ? c.word.split('').join(' ') : '🤟'}</div>`;
    el.innerHTML = `${visual}<b>${c.word}</b><small>${c.fs ? 'Fingerspell' : (HINTS[c.word] || '')}</small>`;
    out.append(el); return el;
  });
  // Highlight cards in sequence, in time with the device animation.
  clearInterval(playTimer); let i = 0;
  const step = () => { els.forEach((e, j) => e.classList.toggle('now', j === i)); i++; if (i > els.length) clearInterval(playTimer); };
  step(); playTimer = setInterval(step, 1600);
  api('/api/device/show', { gloss: cards.map((c) => (c.fs ? 'FS-' : '') + c.word).join(' '), caption, from }).catch((e) => msg('Device: ' + e.message));
}

// ---------------------------------------------------------------- Agora transcripts (RTC data stream)
const chunks = new Map();
function onStreamMessage(_uid, data) {
  const text = new TextDecoder().decode(data);
  const [id, idx, total, b64] = text.split('|');
  if (b64 === undefined) return;
  const entry = chunks.get(id) || { parts: [], total: Number(total) };
  entry.parts[Number(idx) - 1] = b64; chunks.set(id, entry);
  if (entry.parts.filter(Boolean).length < entry.total) return;
  chunks.delete(id);
  try {
    const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(entry.parts.join('')), (c) => c.charCodeAt(0))));
    onTranscript(json);
  } catch {}
}
let lastUserText = '';
function onTranscript(m) {
  const obj = m.object || '';
  const final = m.final === true || m.turn_status === 1;
  if (obj === 'user.transcription') {
    $('heard').textContent = m.text || ''; $('heard').classList.remove('muted');
    if (final && m.text) { lastUserText = m.text; log('Hearing person', m.text); api('/api/device/buzz', { ms: 120 }).catch(() => {}); }
  } else if (obj === 'assistant.transcription') {
    const t = (m.text || '').trim();
    if (!final || !t) return;
    const g = t.match(/\{([^}]*)\}/);
    if (g) showSigns(g[1], lastUserText, 'Heard');
    else log('BiCara voice', t);
  }
}

// ---------------------------------------------------------------- session
async function startSession() {
  $('btn-session').disabled = true; msg('Starting Agora agent…');
  try {
    const info = await api('/api/agent/start', { vocab: state.signs });
    const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
    client.on('user-published', async (user, type) => {
      await client.subscribe(user, type);
      if (type === 'audio') { state.agentAudio = user.audioTrack; user.audioTrack.play(); }
    });
    client.on('stream-message', onStreamMessage);
    await client.join(info.appId, info.channel, info.token, info.uid);
    state.micTrack = await AgoraRTC.createMicrophoneAudioTrack({ AEC: true, ANS: true, AGC: true });
    await client.publish(state.micTrack);
    await state.micTrack.setEnabled($('chk-mic').checked);
    Object.assign(state, { client, session: info });
    pill('pill-agora', 'Agora: live', 'on'); msg('Conversation running. Sign on the left, speak on the right.');
    $('btn-session').textContent = '■ Stop'; log('System', 'Agora Conversational AI agent joined channel ' + info.channel);
  } catch (e) {
    msg('Could not start Agora: ' + e.message + ' (offline mode still works)'); pill('pill-agora', 'Agora: error', 'warn');
    startOfflineListening();
  } finally { $('btn-session').disabled = false; }
}
async function stopSession() {
  try { state.micTrack?.close(); await state.client?.leave(); await api('/api/agent/stop', {}); } catch {}
  Object.assign(state, { client: null, session: null, micTrack: null });
  pill('pill-agora', 'Agora: off'); $('btn-session').textContent = '▶ Start conversation';
}

// Offline fallback for voice -> sign (browser speech recognition + local word matching).
let rec = null;
function startOfflineListening() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition; if (!SR || rec) return;
  rec = new SR(); rec.continuous = true; rec.interimResults = true; rec.lang = 'en-US';
  rec.onresult = (e) => {
    const r = e.results[e.results.length - 1]; const t = r[0].transcript;
    $('heard').textContent = t; $('heard').classList.remove('muted');
    if (r.isFinal) { log('Hearing person', t); showSigns(localGloss(t), t, 'Heard'); }
  };
  rec.onend = () => { if (rec) rec.start(); };
  rec.start(); pill('pill-agora', 'Offline mode', 'warn');
}
function localGloss(text) {
  const words = text.toUpperCase().replace(/[^A-Z\s']/g, ' ').split(/\s+/).filter(Boolean);
  const stop = new Set(['A', 'AN', 'THE', 'IS', 'ARE', 'AM', 'TO', 'OF', 'DO', 'DOES', 'CAN', 'COULD', 'WOULD', 'PLEASE?']);
  return words.filter((w) => !stop.has(w)).map((w) => (state.signs.includes(w) || HINTS[w] ? w : 'FS-' + w)).slice(0, 8).join(' ');
}

// ---------------------------------------------------------------- device status
async function pollDevice() {
  try {
    const s = await api('/api/device/status');
    pill('pill-device', s.connected ? 'Mosaico: connected' : (s.gateway ? 'Mosaico: waiting' : 'Mosaico: offline'), s.connected ? 'on' : 'warn');
  } catch { pill('pill-device', 'Mosaico: offline', 'warn'); }
}

// ---------------------------------------------------------------- wire up
async function main() {
  loadModel(); renderSigns(); loadServerModel();
  const cfg = await api('/api/config').catch(() => ({ langs: { en: 'English' } }));
  state.langs = cfg.langs; state.agoraConfigured = cfg.agoraConfigured;
  $('sel-lang').innerHTML = Object.entries(cfg.langs).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  if (!cfg.agoraConfigured) pill('pill-agora', 'Agora: no keys', 'warn');
  $('btn-session').onclick = () => (state.session ? stopSession() : startSession());
  $('chk-mic').onchange = () => state.micTrack?.setEnabled($('chk-mic').checked);
  try { $('sel-rot').value = localStorage.getItem('bicara-rot') || '270'; } catch {}
  $('sel-rot').onchange = (e) => { try { localStorage.setItem('bicara-rot', e.target.value); } catch {} };
  $('sel-cam').onchange = (e) => setCamera(e.target.value).catch((err) => msg('Camera: ' + err.message));
  $('btn-speak').onclick = speakTokens;
  $('btn-undo').onclick = () => { state.tokens.pop(); renderTokens(); };
  $('btn-clear').onclick = () => { state.tokens = []; renderTokens(); };
  $('btn-add').onclick = () => {
    const v = $('new-sign').value.trim().toUpperCase().replace(/\s+/g, '-'); if (!v || state.signs.includes(v)) return;
    state.signs.push(v); $('new-sign').value = ''; persist(); renderSigns();
  };
  $('btn-save').onclick = async () => {
    persist();
    try { await api('/api/model', { signs: state.signs, samples: state.samples, thumbs: state.thumbs }); msg('Model saved to server (data/model.json)'); }
    catch (e) { msg('Save failed: ' + e.message); }
  };
  $('btn-export').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ signs: state.signs, samples: state.samples, thumbs: state.thumbs })], { type: 'application/json' }));
    a.download = 'bicara-model.json'; a.click();
  };
  $('file-import').onchange = async (e) => {
    const m = JSON.parse(await e.target.files[0].text()); Object.assign(state, { signs: m.signs, samples: m.samples, thumbs: m.thumbs || {} });
    persist(); renderSigns(); msg('Model imported');
  };
  const typed = async () => {
    const t = $('type-text').value.trim(); if (!t) return; $('type-text').value = '';
    $('heard').textContent = t; lastUserText = t; log('Typed', t);
    if (state.session) { try { await api('/api/text-to-sign', { text: t }); return; } catch (e) { msg(e.message); } }
    showSigns(localGloss(t), t, 'Typed');
  };
  $('btn-type').onclick = typed; $('type-text').onkeydown = (e) => { if (e.key === 'Enter') typed(); };
  $('btn-replay').onclick = () => state.lastGloss && showSigns(state.lastGloss, $('heard').textContent, 'Replay');

  pollDevice(); setInterval(pollDevice, 4000);
  msg('Loading hand tracking…');
  await initLandmarker(); msg('Ready. Train your signs, then press Start conversation.');
  const st = await api('/api/device/status').catch(() => ({}));
  await setCamera(st.connected ? 'device' : 'webcam').catch(() => setCamera('webcam'));
  $('sel-cam').value = state.camSource;
  loop();
}
main();
