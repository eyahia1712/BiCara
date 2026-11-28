// Bridge to the ESP-Mosaico over USB through the ESP-Iris project Gateway.
//  - show(): sends sign output to the device screen (custom RPC 0x5B01/1)
//  - camera: pulls JPEG frames from the device and re-serves them as MJPEG
//    at /api/device/camera.mjpg
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const WORKSPACE = process.env.MOSAICO_WORKSPACE || path.join(os.homedir(), 'esp/esp-mosaico-vibe');
const PROJECT = process.env.MOSAICO_PROJECT || 'projects/bicara';
const PYTHON = process.env.MOSAICO_PYTHON || '/opt/homebrew/bin/python3.12';
const RPC_SERVICE = 0x5b01;
const RPC_SHOW = 1;
const RPC_BUZZ = 2;

let gatewayUrl = null;
let deviceId = null;
let runProc = null;
let lastError = null;
let latestFrame = null;           // Buffer (JPEG)
let frameCount = 0;
const frameListeners = new Set();

function log(...a) { console.log('[device]', ...a); }

export function startGateway() {
  if (runProc) return;
  runProc = spawn(PYTHON, ['mosaico.py', 'iris', 'run', '--project', PROJECT], { cwd: WORKSPACE });
  const onData = (buf) => {
    const text = buf.toString();
    const m = text.match(/https?:\/\/(127\.0\.0\.1|localhost):\d+/);
    if (m && !gatewayUrl) { gatewayUrl = m[0]; log('gateway at', gatewayUrl); connect(); }
  };
  runProc.stdout.on('data', onData);
  runProc.stderr.on('data', onData);
  runProc.on('exit', (code) => { log('gateway client exited', code); runProc = null; gatewayUrl = null; deviceId = null; setTimeout(startGateway, 3000); });
}

async function api(p, opts = {}) {
  if (!gatewayUrl) throw new Error('Device gateway not ready');
  const res = await fetch(gatewayUrl + p, {
    ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || body?.message || (typeof body?.error === 'string' ? body.error : '') || `HTTP ${res.status}`);
  return body;
}

async function connect() {
  try {
    const list = await api('/v2/devices');
    const devices = list.devices || list.items || list;
    const d = (Array.isArray(devices) ? devices : []).find((x) => x.connected !== false) || devices?.[0];
    deviceId = d?.device_id || d?.id || null;
    if (!deviceId) throw new Error('No Mosaico connected over USB');
    log('device', deviceId);
    lastError = null;
    openCamera();
  } catch (e) {
    lastError = String(e.message || e);
    setTimeout(connect, 3000);
  }
}

// Camera frames are pulled over USB: the BiCara firmware serves the camera
// as the ESP-Iris "screenshot" backend (JPEG), ~15 fps on USB 2.0 HS.
let polling = false;
let demandUntil = 0;
export function demand() { demandUntil = Date.now() + 2000; }
function openCamera() {
  if (polling || !gatewayUrl || !deviceId) return;
  polling = true;
  const loop = async () => {
    while (gatewayUrl && deviceId) {
      if (frameListeners.size === 0 && latestFrame && Date.now() > demandUntil) { await sleep(100); continue; }
      try {
        const res = await fetch(`${gatewayUrl}/v2/devices/${deviceId}/screenshot`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        const buf = Buffer.from(await res.arrayBuffer());
        if (res.ok && buf[0] === 0xff && buf[1] === 0xd8) {
          latestFrame = buf; frameCount++;
          for (const fn of frameListeners) fn(buf);
        } else { await sleep(300); }
      } catch { await sleep(500); }
    }
    polling = false;
  };
  loop();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, text, deadline_ms = 1500) {
  if (!deviceId) throw new Error(lastError || 'Device not connected');
  return api(`/v2/devices/${deviceId}/rpc/raw`, {
    method: 'POST',
    body: JSON.stringify({ service_id: RPC_SERVICE, method_id: method, payload_text: text, deadline_ms }),
  });
}

// Payload: "<from-label>\n<GLOSS WORDS>\n<caption>" (UTF-8, kept short).
export async function show({ gloss = '', caption = '', from = '' }) {
  const clean = (s, n) => String(s).replace(/[\r\n]+/g, ' ').slice(0, n);
  await rpc(RPC_SHOW, `${clean(from, 40)}\n${clean(gloss.toUpperCase(), 160)}\n${clean(caption, 200)}`);
  return { ok: true };
}

export async function buzz(ms = 150) { await rpc(RPC_BUZZ, String(ms)); return { ok: true }; }

export function status() {
  return { gateway: Boolean(gatewayUrl), deviceId, connected: Boolean(deviceId), error: lastError,
           camera: { streaming: polling, frames: frameCount }, speakerBytes: spkBytes };
}

// ---------------- audio: device mic -> host, host -> device speaker ----------------
const RPC_AUDIO = 3;
const RPC_STOP = 4;
const micListeners = new Set();
let micWs = null;
export function onMic(fn) { micListeners.add(fn); openMic(); return () => micListeners.delete(fn); }
function openMic() {
  if (micWs || !gatewayUrl || !deviceId) return;
  // Ask the device to start streaming its microphone (ESP-Iris AUDIO channel).
  api(`/v2/devices/${deviceId}/mirror/start`, { method: 'POST', body: JSON.stringify({ channel: 'audio', fps: 10 }) })
    .catch((e) => { lastError = 'mic start: ' + e.message; });
  micWs = new WebSocket(gatewayUrl.replace(/^http/, 'ws') + `/v2/devices/${deviceId}/streams/audio`);
  micWs.binaryType = 'arraybuffer';
  micWs.onmessage = (ev) => {
    if (typeof ev.data === 'string') return;
    const buf = Buffer.from(ev.data);
    const pcm = buf.subarray(4 + buf.readUInt32LE(0));
    for (const fn of micListeners) fn(pcm);
  };
  micWs.onclose = () => { micWs = null; if (micListeners.size) setTimeout(openMic, 1500); };
  micWs.onerror = () => {};
}

let playQueue = [];
let playing = false;
let spkBytes = 0;
let gain = 2.0;                                  // digital boost on top of the codec volume
export function setGain(g) { gain = Math.max(0, Math.min(4, Number(g) || 0)); return gain; }
export function getGain() { return gain; }
export function playPcm(buf) {
  spkBytes += buf.length;
  if (gain !== 1) {
    const out = Buffer.alloc(buf.length & ~1);
    for (let i = 0; i < out.length; i += 2) {
      const v = Math.round(buf.readInt16LE(i) * gain);
      out.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, i);
    }
    buf = out;
  }
  // ESP-Iris RPC requests are limited to ~1 KB; 1024 bytes = 32 ms of 16 kHz audio.
  for (let o = 0; o < buf.length; o += 1024) playQueue.push(buf.subarray(o, Math.min(o + 1024, buf.length)));
  if (!playing) pump();
}
async function pump() {
  playing = true;
  while (playQueue.length && deviceId) {
    const chunk = playQueue.shift();
    try {
      await api(`/v2/devices/${deviceId}/rpc/raw`, {
        method: 'POST',
        body: JSON.stringify({ service_id: RPC_SERVICE, method_id: RPC_AUDIO, payload_base64: chunk.toString('base64'), deadline_ms: 1000 }),
      });
    } catch (e) { lastError = String(e.message || e); }
  }
  playing = false;
}
export async function stopAudio() { playQueue = []; await rpc(RPC_STOP, '').catch(() => {}); }

// Fallback frames (laptop webcam via sign_worker.py) feed the same dashboard stream.
export function injectFrame(buf) { latestFrame = buf; frameCount++; for (const fn of frameListeners) fn(buf); }

export function getLatestFrame() { return latestFrame; }
export function onFrame(fn) { frameListeners.add(fn); return () => frameListeners.delete(fn); }
