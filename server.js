// BiCara server: starts an Agora Conversational AI agent, issues RTC tokens,
// and bridges sign <-> voice. Also relays sign output to the ESP-Mosaico device.
import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  AgoraClient, Agent, Area, DeepgramSTT, OpenAI, OpenAITTS,
  ExpiresIn, generateRtcToken,
} from 'agora-agents';
import * as device from './device.js';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: appCertificate } = process.env;
const PORT = Number(process.env.PORT || 3000);
const AGENT_UID = 1000;
const USER_UID = 2000;

const LANGS = {
  en: 'English', ms: 'Bahasa Melayu', zh: 'Mandarin Chinese', ta: 'Tamil',
  ar: 'Arabic', hi: 'Hindi', id: 'Bahasa Indonesia', ja: 'Japanese', es: 'Spanish',
};

function systemPrompt(vocab) {
  return `You are BiCara, a live interpreter between a Deaf signer and a hearing person.

There are exactly two kinds of input:

1) A message that starts with "[SIGN->VOICE lang=XX]" followed by sign gloss words
   (for example "HELLO HELP WATER"). Turn the gloss into ONE short, natural, polite
   spoken sentence in the language named by XX, as the signer would say it in first person.
   Reply with that sentence only. No brackets, no explanations.

2) Anything else is real speech from the hearing person, in any language.
   Do NOT answer it. Translate its meaning into sign gloss for the Deaf person and reply
   ONLY with one pair of curly braces, like {HELLO NAME WHAT}.
   Rules for the gloss:
   - Use UPPERCASE English gloss words, sign-language word order, max 8 words.
   - Prefer these known signs whenever the meaning fits: ${vocab.join(', ')}.
   - For a name or an important word with no known sign, write it as FS-WORD
     (it will be fingerspelled), e.g. {MY NAME FS-AISYAH}.
   - Never output anything outside the braces.`;
}

let session = null;
let sessionInfo = null;

async function startAgent(vocab) {
  if (!appId || !appCertificate) throw new Error('Set AGORA_APP_ID and AGORA_APP_CERTIFICATE in .env');
  if (session) await stopAgent();
  const client = new AgoraClient({ area: Area.US, appId, appCertificate });
  const channel = `bicara-${Date.now()}`;
  const agent = new Agent({
    client,
    advancedFeatures: { enable_rtm: false },
    parameters: { data_channel: 'datastream', enable_error_message: true },
  })
    .withStt(new DeepgramSTT({ model: 'nova-3', language: 'multi' }))
    .withLlm(new OpenAI({
      model: 'gpt-4o-mini',
      systemMessages: [{ role: 'system', content: systemPrompt(vocab) }],
      maxHistory: 10,
      params: { max_tokens: 120, temperature: 0.3 },
    }))
    // skipPatterns: never speak bracketed text, so {GLOSS} output stays silent.
    .withTts(new OpenAITTS({ model: 'tts-1', voice: 'nova', speed: 1.15, skipPatterns: [1, 2, 3, 4, 5] }));

  session = agent.createSession({
    name: channel, channel, agentUid: String(AGENT_UID), remoteUids: [String(USER_UID)],
    idleTimeout: 600, expiresIn: ExpiresIn.hours(3),
  });
  console.log('[agent] starting in', channel);
  const agentId = await session.start();
  console.log('[agent] running', agentId);
  const token = generateRtcToken({ appId, appCertificate, channel, uid: USER_UID, expirySeconds: 7200 });
  sessionInfo = { appId, channel, token, uid: USER_UID, agentUid: AGENT_UID, agentId };
  return sessionInfo;
}

async function stopAgent() {
  const s = session; session = null; sessionInfo = null;
  if (s) await s.stop().catch(() => {});
}

const app = express();
app.use((req, res, next) => (req.path === '/api/model' || req.path === '/api/camera/frame' ? next() : express.json({ limit: '2mb' })(req, res, next)));
app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req)); } catch (e) {
    console.error(e); res.status(500).json({ error: String(e?.message || e) });
  }
};

app.get('/api/config', wrap(async () => ({
  langs: LANGS, agoraConfigured: Boolean(appId && appCertificate), device: device.status(),
})));
app.post('/api/agent/start', wrap((req) => startAgent(req.body?.vocab || [])));
app.post('/api/engine/log', wrap(async (req) => { console.log('[engine]', req.body?.msg); return { ok: true }; }));
app.get('/api/agent/status', wrap(async () => ({ status: session?.status || 'none', channel: sessionInfo?.channel, agentId: sessionInfo?.agentId })));
app.post('/api/agent/stop', wrap(async () => { await stopAgent(); return { ok: true }; }));

// Sign -> voice: the agent's LLM turns gloss into a sentence in the chosen language and speaks it.
app.post('/api/sign-to-voice', wrap(async (req) => {
  const { gloss, lang = 'en' } = req.body || {};
  if (!session) throw new Error('Agent not started');
  if (!gloss?.trim()) throw new Error('No signs to speak');
  await session.think(`[SIGN->VOICE lang=${LANGS[lang] || lang}] ${gloss.trim()}`, {
    on_speaking_action: 'interrupt', on_listening_action: 'inject',
  }).catch(async (e) => {
    // Fallback: speak the plain words if think() is unavailable on this project.
    console.warn('think failed, falling back to say():', e?.message);
    await session.say(gloss.toLowerCase(), { priority: 'INTERRUPT' });
  });
  return { ok: true };
}));

// Typed text (any language) -> sign gloss, through the same agent LLM (silent reply).
app.post('/api/text-to-sign', wrap(async (req) => {
  const text = String(req.body?.text || '').trim();
  if (!session) throw new Error('Agent not started');
  if (!text) throw new Error('No text');
  await session.think(text, { on_speaking_action: 'interrupt', on_listening_action: 'inject' });
  return { ok: true };
}));

// Trained sign model (landmark samples + thumbnails), saved so the team shares one model.
const MODEL_PATH = path.join(__dirname, 'data', 'model.json');
app.get('/api/model', wrap(async () => {
  try { return JSON.parse(await fs.readFile(MODEL_PATH, 'utf8')); } catch { return {}; }
}));
app.post('/api/model', express.json({ limit: '25mb' }), wrap(async (req) => {
  await fs.mkdir(path.dirname(MODEL_PATH), { recursive: true });
  await fs.writeFile(MODEL_PATH, JSON.stringify(req.body));
  return { ok: true };
}));

// ---------------- Device-only flow (sign_worker.py reads the Mosaico camera) ----------------
let currentLang = process.env.BICARA_LANG || 'en';
let mode = 'instant';                        // 'instant' = speak each sign now, 'sentence' = wait for a pause
// Ready-made phrases: instant mode speaks these directly (no LLM round trip).
const PHRASES = {
  en: { HELLO: 'Hello!', 'THANK-YOU': 'Thank you!', PLEASE: 'Please.', YES: 'Yes.', NO: 'No.', OK: 'Okay.', 'I-LOVE-YOU': 'I love you!',
        WAIT: 'Please wait a moment.', YOU: 'You.', ME: 'Me.', SEE: 'I see.', WATER: 'I need some water, please.', CALL: 'Please call someone.',
        LATER: 'See you later.', SORRY: 'Sorry.', EAT: 'I would like to eat.', SLOW: 'Please slow down.', DOCTOR: 'I need a doctor.',
        HELP: 'Please help me!', WHAT: 'What?', PAIN: 'I am in pain.', STOP: 'Stop!', FRIEND: 'My friend.', FOUR: 'Four.' },
  ms: { HELLO: 'Helo!', 'THANK-YOU': 'Terima kasih!', PLEASE: 'Tolong.', YES: 'Ya.', NO: 'Tidak.', OK: 'Okey.', 'I-LOVE-YOU': 'Saya sayang awak!',
        WAIT: 'Sila tunggu sebentar.', YOU: 'Awak.', ME: 'Saya.', SEE: 'Saya faham.', WATER: 'Saya perlukan air.', CALL: 'Tolong telefon seseorang.',
        LATER: 'Jumpa lagi.', SORRY: 'Maaf.', EAT: 'Saya mahu makan.', SLOW: 'Tolong perlahan sikit.', DOCTOR: 'Saya perlukan doktor.',
        HELP: 'Tolong saya!', WHAT: 'Apa?', PAIN: 'Saya sakit.', STOP: 'Berhenti!', FRIEND: 'Kawan saya.', FOUR: 'Empat.' },
};
let everyday = {};
const events = new Set();                    // SSE listeners (optional dev view)
const emit = (e) => { for (const res of events) res.write(`data: ${JSON.stringify(e)}\n\n`); };
app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  events.add(res); req.on('close', () => events.delete(res));
});
app.get('/api/settings', wrap(async () => ({ mode, gain: device.getGain(), lang: currentLang })));
app.post('/api/settings', wrap(async (req) => {
  if (req.body?.mode === 'instant' || req.body?.mode === 'sentence') mode = req.body.mode;
  if (req.body?.gain !== undefined) device.setGain(req.body.gain);
  return { mode, gain: device.getGain(), lang: currentLang };
}));
app.get('/api/lang', wrap(async () => ({ lang: currentLang, name: LANGS[currentLang] })));
app.post('/api/lang', wrap(async (req) => {
  if (LANGS[req.body?.lang]) currentLang = req.body.lang;
  device.show({ from: 'Language', gloss: LANGS[currentLang].toUpperCase().split(' ')[0], caption: `Signs will be spoken in ${LANGS[currentLang]}` }).catch(() => {});
  return { lang: currentLang };
}));
app.post('/api/signs/vocab', wrap(async (req) => { everyday = req.body?.signs || {}; return { ok: true, count: Object.keys(everyday).length }; }));
app.get('/api/signs/vocab', wrap(async () => everyday));
app.post('/api/signs/token', wrap(async (req) => {
  const tokens = req.body?.tokens || [];
  const sign = req.body?.sign;
  emit({ type: 'token', sign, tokens });
  await device.show({ from: 'You are signing', gloss: tokens.slice(-6).join(' '), caption: everyday[sign] || '' }).catch(() => {});
  return { ok: true };
}));
app.post('/api/signs/speak', wrap(async (req) => {
  const gloss = (req.body?.tokens || []).join(' ').replace(/-/g, ' ');
  if (!gloss) return { ok: false };
  emit({ type: 'speak', gloss, lang: currentLang });
  await device.show({ from: `Speaking in ${LANGS[currentLang]}`, gloss: (req.body?.tokens || []).join(' '), caption: '...' }).catch(() => {});
  if (!session) {
    emit({ type: 'warn', text: 'Press Start BiCara on the dashboard to enable the voice.' });
    await device.show({ from: 'Press Start on the laptop', gloss: (req.body?.tokens || []).join(' '), caption: 'Voice engine not running' }).catch(() => {});
    return { ok: false, reason: 'engine not started' };
  }
  for (let i = 0; i < 40 && session && session.status !== 'running'; i++) await new Promise((r) => setTimeout(r, 250));
  if (!session || session.status !== 'running') return { ok: false, reason: 'agent not ready' };
  console.log('[speak]', currentLang, gloss);
  const toks = req.body?.tokens || [];
  const phrase = toks.length === 1 && PHRASES[currentLang]?.[toks[0]];
  if (phrase) {                                   // instant path: straight to TTS
    try { await session.say(phrase, { priority: 'INTERRUPT' }); return { ok: true, said: phrase }; }
    catch (e) { console.error('[say] failed, using LLM:', e?.body?.reason || e?.message); }
  }
  try {
    await session.think(`[SIGN->VOICE lang=${LANGS[currentLang]}] ${gloss}`, {
      on_speaking_action: 'interrupt', on_listening_action: 'inject',
    });
  } catch (e) {
    console.error('[speak] failed:', e?.body?.reason || e?.message);
    if (/not in a running state|404|ErrConflict|TaskNotFound/i.test(String(e?.message || e) + JSON.stringify(e?.body || ''))) {
      session = null; sessionInfo = null;
      emit({ type: 'warn', text: 'Agora agent stopped. Press Start BiCara again.' });
    }
    throw e;
  }
  return { ok: true };
}));
// The bridge page reports what the agent said / heard, so the device shows it.
app.post('/api/transcript', wrap(async (req) => {
  const { role, text } = req.body || {};
  emit({ type: 'transcript', role, text });
  console.log('[' + (role === 'assistant' ? 'spoken' : 'heard') + ']', text);
  if (role === 'assistant' && text && !/[{}]/.test(text)) {
    await device.show({ from: `Spoken (${LANGS[currentLang]})`, gloss: '', caption: text }).catch(() => {});
  }
  return { ok: true };
}));

// Voice -> sign output: push the gloss to the ESP-Mosaico screen.
app.post('/api/device/show', wrap(async (req) => { emit({ type: 'show', ...(req.body || {}) }); return device.show(req.body || {}); }));
app.get('/api/device/status', wrap(async () => device.status()));
app.post('/api/device/buzz', wrap(async (req) => device.buzz(req.body?.ms)));

// Live camera from the Mosaico camera module, as MJPEG for an <img> tag.
app.get('/api/device/camera.mjpg', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-store', Connection: 'close',
  });
  const send = (jpeg) => {
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
    res.write(jpeg); res.write('\r\n');
  };
  const last = device.getLatestFrame(); if (last) send(last);
  const off = device.onFrame(send);
  req.on('close', off);
});
let cameraSource = 'mosaico';
let rotation = Number(process.env.BICARA_ROTATE || 270);
app.get('/api/rotation', wrap(async () => ({ rotation })));
app.post('/api/rotation', wrap(async (req) => { rotation = Number(req.body?.rotation) || 0; return { rotation }; }));
app.post('/api/camera/source', wrap(async (req) => { cameraSource = req.body?.source || 'mosaico'; emit({ type: 'camera', source: cameraSource }); return { ok: true }; }));
app.post('/api/camera/frame', express.raw({ type: 'image/jpeg', limit: '2mb' }), (req, res) => { cameraSource = 'webcam'; lastInjected = Date.now(); device.injectFrame(req.body); res.json({ ok: true }); });
let lastInjected = 0;
app.get('/api/device/frame.jpg', (req, res) => {
  const src = Date.now() - lastInjected < 2000 ? 'webcam' : 'mosaico';
  const send = (f) => res.set('Content-Type', 'image/jpeg').set('Cache-Control', 'no-store').set('X-Source', src).send(f);
  if (req.query.demand) {
    device.demand();                         // wait for the next fresh frame
    let off = null;
    const t = setTimeout(() => { off?.(); const f = device.getLatestFrame(); f ? send(f) : res.status(404).end(); }, 1500);
    off = device.onFrame((f) => { clearTimeout(t); off(); send(f); });
    return;
  }
  const f = device.getLatestFrame();
  if (!f) return res.status(404).end();
  send(f);
});

if (process.env.DEVICE !== 'off') device.startGateway();
process.on('SIGINT', async () => { await stopAgent(); process.exit(0); });
const server = app.listen(PORT, () => console.log(`BiCara running at http://localhost:${PORT}`));

// Audio bridge for the Agora session: device mic -> browser (published to Agora),
// agent voice -> device speaker. 16 kHz mono s16le both ways.
const wss = new WebSocketServer({ server });
let spkMsgs = 0;
wss.on('connection', (ws, req) => {
  console.log('[ws] connect', req.url);
  ws.on('close', () => console.log('[ws] close', req.url));
  if (req.url.startsWith('/ws/mic')) {
    const off = device.onMic((pcm) => { if (ws.readyState === 1) ws.send(pcm); });
    ws.on('close', off);
  } else if (req.url.startsWith('/ws/speaker')) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) { if (spkMsgs++ % 50 === 0) console.log('[ws] speaker audio msgs', spkMsgs); device.playPcm(Buffer.from(data)); }
      else if (String(data) === 'stop') device.stopAudio();
    });
  } else ws.close();
});
