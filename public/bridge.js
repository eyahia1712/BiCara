// BiCara engine: keeps the Agora Conversational AI session and routes ALL audio
// through the ESP-Mosaico: device mic -> Agora agent, agent voice -> device speaker.
// The person only ever uses the Mosaico; this page can stay minimised.
const $ = (id) => document.getElementById(id);
const AgoraRTC = window.AgoraRTC;
const RATE = 16000;
let ctx, client, session, micWs, spkWs, micNode, localTrack;
let lastUserText = '';

const log = (t) => { const li = document.createElement('li'); li.textContent = `${new Date().toLocaleTimeString()}  ${t}`; $('log').prepend(li); };
const api = async (p, b) => {
  const r = await fetch(p, b ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) } : {});
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.status); return j;
};

const WORKLETS = `
class Player extends AudioWorkletProcessor {
  constructor() { super(); this.q = []; this.off = 0;
    this.port.onmessage = (e) => { this.q.push(e.data); if (this.q.length > 50) this.q.splice(0, this.q.length - 50); }; }
  process(_, outputs) { const out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      if (!this.q.length) { out[i] = 0; continue; }
      const b = this.q[0]; out[i] = b[this.off++] / 32768;
      if (this.off >= b.length) { this.q.shift(); this.off = 0; } }
    return true; } }
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(1600); this.n = 0; }
  process(inputs) { const ch = inputs[0][0]; if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i])); this.buf[this.n++] = s * 32767;
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; } }
    return true; } }
registerProcessor('sb-player', Player); registerProcessor('sb-capture', Capture);`;

function wsUrl(p) { return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + p; }

let deviceTrackCache = null;
async function setupAudio() {
  if (deviceTrackCache) return deviceTrackCache;
  ctx = new AudioContext({ sampleRate: RATE });
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLETS], { type: 'application/javascript' })));
  // Device mic -> MediaStreamTrack
  micNode = new AudioWorkletNode(ctx, 'sb-player');
  const dest = ctx.createMediaStreamDestination();
  micNode.connect(dest);
  micWs = new WebSocket(wsUrl('/ws/mic')); micWs.binaryType = 'arraybuffer';
  let level = 0;
  micWs.onmessage = (e) => {
    const pcm = new Int16Array(e.data); micNode.port.postMessage(pcm);
    let m = 0; for (let i = 0; i < pcm.length; i += 8) m = Math.max(m, Math.abs(pcm[i]));
    level = Math.max(m / 32768, level * 0.8); $('mic-level').style.width = Math.round(level * 100) + '%';
  };
  spkWs = new WebSocket(wsUrl('/ws/speaker')); spkWs.binaryType = 'arraybuffer';
  deviceTrackCache = dest.stream.getAudioTracks()[0];
  return deviceTrackCache;
}

function routeAgentToDevice(remoteTrack) {
  // Agora hands us the agent's raw audio; resample to 16 kHz mono and stream it to the Mosaico.
  // Keep full volume (frames are taken after the volume stage); only play on the laptop if asked.
  remoteTrack.setVolume(100);
  if ($('chk-laptop').checked) remoteTrack.play();
  $('chk-laptop').onchange = () => ($('chk-laptop').checked ? remoteTrack.play() : remoteTrack.stop());
  let carry = 0, sent = 0, frames = 0, lastLoud = -1e9;
  remoteTrack.setAudioFrameCallback((buffer) => {
    const src = buffer.getChannelData(0), ratio = buffer.sampleRate / RATE;
    const n = Math.floor((src.length - carry) / ratio);
    if (n <= 0) return;
    const out = new Int16Array(n); let peak = 0;
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, src[Math.floor(carry + i * ratio)] || 0));
      out[i] = s * 32767; peak = Math.max(peak, Math.abs(out[i]));
    }
    carry = (carry + n * ratio) - src.length; if (carry < 0) carry = 0;
    frames++;
    const now = performance.now(); if (peak > 120) lastLoud = now;
    if (now - lastLoud < 700 && spkWs?.readyState === 1) { spkWs.send(out.buffer); sent += out.byteLength; }
    if (frames % 500 === 1) fetch('/api/engine/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg: `audio frames ${frames} sent ${sent} peak ${peak} sr ${buffer.sampleRate} ws ${spkWs?.readyState}` }) });
  }, 2048);
  log('Agent voice -> Mosaico speaker (Agora audio frames)');
}

// ---- transcripts from the agent (RTC data stream) ----
const chunks = new Map();
const seen = new Set();
function onStreamMessage(_uid, data) {
  const [id, idx, total, b64] = new TextDecoder().decode(data).split('|');
  if (b64 === undefined) return;
  const e = chunks.get(id) || { parts: [], total: Number(total) };
  e.parts[Number(idx) - 1] = b64; chunks.set(id, e);
  if (e.parts.filter(Boolean).length < e.total) return;
  chunks.delete(id);
  try { onTranscript(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(e.parts.join('')), (c) => c.charCodeAt(0))))); } catch {}
}
function onTranscript(m) {
  const final = m.final === true || m.turn_status === 1;
  if (!final || !m.text) return;
  const key = m.object + '|' + (m.turn_id ?? '') + '|' + m.text;
  if (seen.has(key)) return; seen.add(key);
  if (m.object === 'user.transcription') {
    if (m.text.startsWith('[SIGN->VOICE')) return;
    lastUserText = m.text; log('Heard: ' + m.text); $('heard').textContent = m.text; $('heard').classList.remove('muted');
    api('/api/transcript', { role: 'user', text: m.text }).catch(() => {});
  } else if (m.object === 'assistant.transcription') {
    const g = m.text.match(/\{([^}]*)\}/);
    if (g) {
      log('Signs: ' + g[1]); renderSignOut(g[1]);
      api('/api/device/show', { from: 'Heard', gloss: g[1].trim(), caption: lastUserText }).catch(() => {});
    } else {
      log('Spoke: ' + m.text); $('spoken').textContent = '“' + m.text + '”';
      api('/api/transcript', { role: 'assistant', text: m.text }).catch(() => {});
    }
  }
}

let starting = false;
async function start() {
  if (starting) return; starting = true;
  $('btn-start').disabled = true; $('status').textContent = 'Starting…'; $('status').className = 'pill warn';
  try {
    if (client) { try { localTrack?.close(); await client.leave(); } catch {} client = null; }
    if (ctx?.state === 'suspended') await ctx.resume().catch(() => {});
    const deviceTrack = await setupAudio();
    const vocab = Object.keys(await api('/api/signs/vocab').catch(() => ({})));
    session = await api('/api/agent/start', { vocab });
    client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
    client.on('user-published', async (user, type) => {
      await client.subscribe(user, type);
      if (type === 'audio') routeAgentToDevice(user.audioTrack);
    });
    client.on('stream-message', onStreamMessage);
    await client.join(session.appId, session.channel, session.token, session.uid);
    localTrack = $('chk-laptopmic').checked
      ? await AgoraRTC.createMicrophoneAudioTrack({ AEC: true, ANS: true })
      : AgoraRTC.createCustomAudioTrack({ mediaStreamTrack: deviceTrack });
    await client.publish(localTrack);
    $('status').textContent = 'Engine running'; $('status').className = 'pill on';
    log('Agora agent ' + session.agentId + ' in ' + session.channel);
    api('/api/device/show', { from: 'BiCara ready', gloss: 'HELLO', caption: 'Sign to the camera or speak to me' }).catch(() => {});
    $('btn-start').textContent = 'Restart engine'; $('btn-start').disabled = false;
  } catch (e) {
    $('status').textContent = 'Engine error, retrying…'; $('status').className = 'pill warn'; log('Engine error: ' + e.message);
    setTimeout(() => { starting = false; start(); }, 5000);
  } finally { starting = false; }
}

let vocab = {};
function renderSignOut(gloss) {
  const out = $('sign-out'); out.innerHTML = '';
  for (const w of gloss.trim().split(/\s+/).filter(Boolean)) {
    const fs = w.startsWith('FS-'); const word = fs ? w.slice(3) : w;
    const el = document.createElement('div'); el.className = 'card' + (fs ? ' fs' : '');
    el.innerHTML = `<div class="ph">${fs ? word.split('').join(' ') : '🤟'}</div><b>${word}</b><small>${fs ? 'Fingerspell' : (vocab[word] || '')}</small>`;
    out.append(el);
  }
}
function setRotation(v) { $('cam').className = v === '0' ? '' : 'r' + v; try { localStorage.setItem('sb-rot', v); } catch {} fetch('/api/rotation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rotation: Number(v) }) }).catch(() => {}); }

async function useWebcam() {
  const v = $('webcam');
  v.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
  await v.play();
  const c = document.createElement('canvas'); c.width = 640; c.height = 480; const g = c.getContext('2d');
  $('sel-rot').value = '0'; setRotation('0'); $('btn-webcam').textContent = 'Laptop webcam on';
  log('Sign camera: laptop webcam (backup). Voice, screen and mic stay on the Mosaico.');
  let busy = false;
  setInterval(() => {
    if (busy || v.readyState < 2) return; busy = true;
    g.save(); g.translate(640, 0); g.scale(-1, 1); g.drawImage(v, 0, 0, 640, 480); g.restore();
    c.toBlob((blob) => fetch('/api/camera/frame', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob })
      .finally(() => { busy = false; }), 'image/jpeg', 0.7);
  }, 80);
}

async function initControls() {
  const st = await api('/api/settings').catch(() => ({ gain: 2, mode: 'instant' }));
  const show = (pct) => { $('vol').value = pct; $('vol-val').textContent = pct + '%'; };
  show(Math.round(st.gain * 100)); $('sel-mode').value = st.mode;
  let t = null;
  const setVol = (pct) => { pct = Math.max(0, Math.min(400, pct)); show(pct); clearTimeout(t);
    t = setTimeout(() => api('/api/settings', { gain: pct / 100 }).catch(() => {}), 60); };
  $('vol').oninput = (e) => setVol(Number(e.target.value));
  $('vol-up').onclick = () => setVol(Number($('vol').value) + 25);
  $('vol-down').onclick = () => setVol(Number($('vol').value) - 25);
  $('sel-mode').onchange = (e) => { api('/api/settings', { mode: e.target.value }); log('Mode: ' + e.target.value); };
  $('btn-test').onclick = () => api('/api/signs/speak', { tokens: ['HELLO'] }).then(() => log('Test: HELLO')).catch((e) => log('Test failed: ' + e.message));
}

async function main() {
  initControls();
  $('btn-webcam').onclick = () => useWebcam().catch((e) => log('Webcam: ' + e.message));
  try { $('sel-rot').value = localStorage.getItem('sb-rot') || '270'; } catch { $('sel-rot').value = '270'; }
  setRotation($('sel-rot').value); $('sel-rot').onchange = (e) => setRotation(e.target.value);
  $('cam').src = '/api/device/camera.mjpg';
  $('cam').onload = () => { $('cam-none').hidden = true; };
  vocab = await api('/api/signs/vocab').catch(() => ({}));
  $('vocab').textContent = Object.entries(vocab).map(([k, v]) => `${k} = ${v}`).join(' · ') || 'Start sign_worker.py to load the sign set.';
  const cfg = await api('/api/config');
  const cur = await api('/api/lang');
  $('sel-lang').innerHTML = Object.entries(cfg.langs).map(([k, v]) => `<option value="${k}" ${k === cur.lang ? 'selected' : ''}>${v}</option>`).join('');
  $('sel-lang').onchange = (e) => api('/api/lang', { lang: e.target.value });
  $('btn-start').onclick = start;
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'token') { log('Sign: ' + ev.sign); $('sign').textContent = ev.sign; $('sign-hint').textContent = vocab[ev.sign] || ''; $('tokens').textContent = ev.tokens.join(' '); }
    if (ev.type === 'warn') { log('⚠️ ' + ev.text + ' Restarting…'); setTimeout(start, 1000); }
    if (ev.type === 'speak') { log('Speaking: ' + ev.gloss); $('spoken').textContent = '…'; }
    if (ev.type === 'show' && ev.from === 'Heard') renderSignOut(ev.gloss);
    if (ev.type === 'camera') { log('Camera source: ' + ev.source); if (ev.source === 'webcam') { $('sel-rot').value = '0'; setRotation('0'); } }
  };
  // Start automatically (Chrome must allow audio autoplay; the launcher sets that flag).
  setTimeout(() => start(), 800);
  document.addEventListener('click', () => ctx?.state === 'suspended' && ctx.resume(), { once: false });
  setInterval(async () => {
    const s = await api('/api/device/status').catch(() => ({}));
    $('dev').textContent = s.connected ? `Mosaico connected · ${s.camera?.frames ? 'camera live' : 'no camera frames'}` : 'Mosaico not connected';
    $('dev').className = 'pill ' + (s.connected && s.camera?.frames ? 'on' : 'warn');
  }, 2000);
}
main();
