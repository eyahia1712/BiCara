# <img src="docs/logo.svg" alt="BiCara logo" width="34" height="34" valign="middle" /> BiCara

Let your hands speak.

**BiCara is a small device that turns sign language into speech, and speech back into signs. You sign to its camera, Agora Conversational AI finds the words, and the device says them out loud, in any language.**

![BiCara on the ESP-Mosaico: a signer on screen, captioned "I am in pain"](docs/bicara-device.jpg)

*"Bicara" means "to speak" in Malay. Sign 🖐 HELLO to the ESP-Mosaico, and it says "Hello!", "Helo!" or "你好".*

---

## 🔗 Links

| Resource | Link |
|---|---|
| 💻 **GitHub Repository** | **[github.com/eyahia1712/BiCara](https://github.com/eyahia1712/BiCara)** |
| 🎬 **Demo Video** | **[Watch the 2-minute demo](#)** |
| 🎙️ **Agora Evidence (PDF)** | **[How BiCara uses Agora, with proof](docs/BiCara-Agora-Evidence.pdf)** |
| 👥 **Team Profile (PDF)** | **[The Minions team profile](docs/BiCara-Team-Profile.pdf)** |
| 🏗️ **Architecture Overview** | **[See the architecture](#architecture)** |
| 🎙️ **Agora Explanation** | **[How we use Agora](#agora)** |

## 📋 Team Information

| Field | Details |
|---|---|
| **Project** | BiCara |
| **Team Name** | The Minions |
| **Event** | Physical AI Hackathon Malaysia 2026 |
| **Track** | Social Impact |
| **Team Leader** | Eya Hia |
| **Number of Members** | 4 |

---

## 💡 Overview

### Problem

| 🧏 | 🤝 | 🌍 |
|:---:|:---:|:---:|
| **44,000+** | **~60** | **70 million** |
| Deaf people in Malaysia | active sign language interpreters for all of them | Deaf people use sign language worldwide |

- **Most people cannot sign**, so a Deaf person at a clinic, counter or shop is often not understood.
- **Interpreters are rare and must be booked**, so everyday moments go without one.
- **Typing on a phone is slow** and needs the same hands the person signs with.

**A Deaf person should not need to wait for one of 60 interpreters to say "I need a doctor".**

### Solution

BiCara puts a sign language interpreter in a device that fits in your hand.

| | Step | What happens |
|:---:|---|---|
| ✋ | **1. Sign** | You sign to the **ESP-Mosaico camera**. BiCara recognises 24 everyday signs, with no training. |
| 🧠 | **2. Understand** | **Agora Conversational AI** turns the signs into a natural sentence, in the language you choose. |
| 🔊 | **3. Speak** | The **Mosaico speaker** says it out loud, and the **screen** shows what was said. |
| 🗣️ | **4. Reply** | The other person speaks to the **Mosaico mic**, in any language, and the **screen shows the reply as signs**. |

**One device. Two ways. Any language.**

### What it looks like

| You sign | The Mosaico shows | The Mosaico says |
|:---:|:---:|:---:|
| 🖐 Open hand | HELLO | "Hello!" |
| 👍 Thumbs up | YES | "Yes." |
| 🖐 + 🤟 | HELLO · I-LOVE-YOU | "Hello, I love you!" |
| W-hand | WATER | "I need some water, please." |
| ✊ on 🖐 | HELP | "Please help me!" |
| 👍 in Malay mode | YES · THANK-YOU | "Ya, terima kasih." |

### Key Features

- **Device-first** — camera, microphone, speaker and screen are all on the ESP-Mosaico
- **24 everyday signs** — recognised from hand shape, no training needed; custom signs can be recorded
- **Instant or sentence mode** — one sign = one phrase, or several signs = one natural sentence
- **Any spoken language** — English, Bahasa Melayu, Mandarin, Tamil, Arabic, Hindi and more
- **Voice to sign** — speech becomes signs and captions on the device screen
- **Fast** — 0.68 s from a recognised sign to the first sound from the device
- **Live control** — volume, mode and language from the BiCara Live page
- **Self-healing** — the voice engine restarts itself if the agent session ends

### Tech Stack

| Layer | Technology | Why |
|---|---|---|
| Device | **ESP-Mosaico** (ESP32-S31), Camera Module, ES8311 mic + speaker, 480×480 screen | One small device the signer and listener share |
| Firmware | ESP-IDF 6.2, ESP-Iris, GSP UI, hardware JPEG encoder | Camera, audio and screen over one USB cable |
| Conversational AI | **Agora Conversational AI Engine** (`agora-agents`): Deepgram nova-3, GPT-4o-mini, OpenAI TTS | Hears, understands and speaks, all Agora-managed |
| Real-time | **Agora RTC Web SDK** + RTC data stream | Carries the device mic to the agent and its voice back to the device |
| Sign recognition | MediaPipe Hand Landmarker + sign classifier (Python) | Reads hand shapes from the Mosaico camera |
| Server | Node.js, Express, WebSocket | Connects the device, the recogniser and Agora |

---

<a id="architecture"></a>

## 🏗️ Architecture Overview

```mermaid
flowchart TB
  subgraph Users["People"]
    direction LR
    S["Deaf signer<br/>signs with their hands"]
    H["Hearing person<br/>speaks any language"]
  end

  subgraph DEV["ESP-Mosaico device"]
    direction LR
    CAM["Camera Module<br/>sees the signs"]
    MIC["Microphone<br/>hears the reply"]
  end

  S --> CAM
  H --> MIC

  subgraph E["BiCara engine"]
    direction TB
    E1["1 · Camera frames<br/>15 per second over USB"] --> E2["2 · Hand tracking<br/>21 points on each hand"]
    E2 --> E3["3 · Sign recogniser<br/>24 everyday signs"]
    E3 --> E4["4 · Sign to words<br/>instant phrase or sentence"]
    E4 --> E5["5 · Agora voice<br/>speaks in the chosen language"]
    E5 --> E6["6 · Device output<br/>voice, signs and captions"]
  end

  CAM --> E1
  MIC --> E5
  V[("Sign vocabulary<br/>24 signs and hints")] --> E3
  L["Language choice<br/>English, Malay,<br/>Mandarin, Tamil"] -.-> E4
  E4 -- "say · think" --> AG["Agora Conversational AI<br/>speech to text, LLM,<br/>text to speech, RTC"]
  AG -- "voice and sign gloss" --> E5

  subgraph OUT["Back on the ESP-Mosaico"]
    direction LR
    SPK["Speaker<br/>the listener hears the signer"]
    LCD["Screen<br/>the signer reads the reply as signs"]
  end
  E6 --> SPK
  E6 --> LCD
```

| Part | What it does |
|---|---|
| 📟 **ESP-Mosaico** | The only thing people use. Sends camera video and mic audio over USB; plays the voice and shows signs and captions. |
| ✋ **Sign recogniser** | Tracks both hands on every camera frame and recognises 24 everyday signs from the hand shape. |
| ⚡ **BiCara engine** | Sends signs to Agora, carries the device mic and speaker over Agora RTC, and updates the device screen. |
| 🎙️ **Agora Conversational AI** | Hears speech in any language, writes sentences and sign gloss with the LLM, and speaks with natural TTS. |

---

<a id="agora"></a>

## 🎙️ How We Use Agora

Agora is the **voice and the brain** of BiCara. The device can see a sign, but Agora is what lets it **say** it, in any language.

| Agora product | How BiCara uses it |
|---|---|
| **Conversational AI Engine** | One agent per session, started with the Agora Agents SDK. Speech to text, LLM and text to speech are all Agora-managed. |
| **`session.say()`** | **Instant mode:** one sign is spoken straight away (WATER → *"I need some water, please."*). |
| **`session.think()`** | **Sentence mode:** the LLM turns several signs into one sentence in the chosen language (YES + THANK-YOU → *"Ya, terima kasih."*). |
| **Speech to text + LLM** | **Voice → sign:** the hearing person's speech is turned into sign gloss like `{HELLO NAME FS-AISYAH}`, shown on the device. |
| **TTS skip patterns** | Keeps the sign gloss silent, so only real sentences are spoken. |
| **RTC Web SDK** | Publishes the **Mosaico mic** into the channel and streams the agent's voice to the **Mosaico speaker**. |
| **RTC data stream** | Delivers live transcripts that drive the captions. |

```js
const agent = new Agent({ client, parameters: { data_channel: 'datastream' } })
  .withStt(new DeepgramSTT({ model: 'nova-3', language: 'multi' }))
  .withLlm(new OpenAI({ model: 'gpt-4o-mini', systemMessages: [{ role: 'system', content: prompt }] }))
  .withTts(new OpenAITTS({ model: 'tts-1', voice: 'nova', speed: 1.15, skipPatterns: [1, 2, 3, 4, 5] }));
const session = agent.createSession({ channel, agentUid: '1000', remoteUids: ['2000'] });
await session.start();

await session.say('I need some water, please.');                     // instant sign
await session.think('[SIGN->VOICE lang=Bahasa Melayu] YES THANK YOU');  // -> "Ya, terima kasih."
```

## 🔧 How We Use ESP-Mosaico

| Part | Use in BiCara |
|---|---|
| 📷 **Camera Module** | Live video to the sign recogniser (hardware JPEG, ~15 fps over USB) |
| 🎙️ **Microphone** | The hearing person's voice, streamed to Agora (muted while the speaker plays) |
| 🔊 **Speaker** | The Agora voice, saying what the signer signed |
| 🖥️ **480×480 screen** | The current sign, the language, the sentence spoken and signs for the reply |

---

## 🏆 How BiCara Meets the Judging Criteria

| Criterion | BiCara |
|---|---|
| **Physical AI & Technical Execution** | Camera, mic, speaker and screen on the ESP-Mosaico; custom firmware; hand tracking in real time |
| **Agora Integration** | Conversational AI Engine (`say`, `think`, STT, LLM, TTS) and RTC carry every word, both ways |
| **Functionality & Reliability** | Works end to end; 0.68 s sign → voice; the engine restarts itself |
| **Innovation & Creativity** | A two-way sign ⇄ voice interpreter in a pocket device |
| **Social Impact** | ~60 interpreters for 44,000+ Deaf Malaysians: BiCara is there when they are not |
| **Presentation & Demo** | Sign HELLO to the device and it says "Hello!" — live |

---

## 📁 Project Structure

```
.
├── server.js            # Agora agent, device bridge, APIs
├── device.js            # ESP-Mosaico over USB: camera, screen, mic, speaker
├── sign_worker.py       # Hand tracking + 24 everyday signs
├── public/
│   ├── bridge.html/.js  # BiCara Live: camera view, controls, Agora voice engine
│   └── index.html       # Sign trainer for custom signs
├── firmware/            # ESP-Mosaico app (ESP-IDF + ESP-Iris)
│   ├── main/            # Boot, display, USB link
│   └── components/      # Sign screen, camera, mic + speaker
├── scripts/             # Model download
├── start-all.sh         # Starts everything
├── reinstall-device.sh  # Puts BiCara back on the device
├── docs/                # Logo, banner, screenshots
└── .env.example         # Agora App ID + Certificate
```

---

## 🚀 How to Run

**1. Flash the ESP-Mosaico** (Camera Module in the left slot, connected by USB-C)

```bash
cp -r firmware ~/esp/esp-mosaico-vibe/projects/bicara
cd ~/esp/esp-mosaico-vibe && python3 mosaico.py iris system-update --project projects/bicara
```

Then power-cycle the device once so the camera starts cleanly.

**2. Start BiCara**

```bash
git clone https://github.com/eyahia1712/BiCara.git && cd BiCara
npm install
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && ./scripts/get-model.sh
cp .env.example .env     # add your Agora App ID + App Certificate
./start-all.sh
```

**3. Sign 🖐 HELLO to the Mosaico.** It says "Hello!".

---

## 🧗 Challenges & Learnings

| Challenge | What we did |
|---|---|
| 📷 The camera sent no picture | Traced it to an add-on module starving the camera's power, and made the firmware wait for USB before starting the camera |
| 🔌 The device vanished from USB | Vibration motor spikes dropped the USB link, so we turned haptics off |
| 🔇 The agent's voice was silent | Tapped Agora's own audio frames with `setAudioFrameCallback` |
| ⏱️ Speech felt slow | Instant phrases skip the LLM: 0.68 s from sign to sound |

## 🔭 Future Improvements

- [ ] Malaysian Sign Language (BIM) vocabulary, built with the Deaf community
- [ ] Signs that move, not only hand shapes
- [ ] Hand tracking on the ESP32-S31 itself, with no laptop
- [ ] An animated signing avatar for replies

## 👥 Team

| Name | Role |
|---|---|
| **Eya Hia** | Team Leader & Lead Developer |
| **Thilak** | Hardware & Device Integration |
| **Thin Yati Oo** | Research, UX & Presentation |
| **Elmutaz Hussain** | AI, Testing & Demo |

---

## ✅ Submission Checklist

- [x] Public GitHub repository with README
- [x] Architecture overview
- [x] Agora explanation
- [ ] Demo video (under 2 minutes)
- [ ] Track selected on the submission platform
- [x] No API keys or secrets in the repository

---

*BiCara · Team The Minions · Physical AI Hackathon Malaysia 2026*
