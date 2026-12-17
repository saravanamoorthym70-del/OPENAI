<div align="center">

<img src="assets/ultron-banner.png" alt="Open Ultron: the glowing red neural orb next to the word ULTRON" width="820">

# Open Ultron

### Your own voice AI assistant, running on your PC, for $0.

Say **"Ultron"**. Ask anything. Get a spoken answer in under a second.<br>
Choose a hosted provider or a local model. Cloud requests are sent to the configured provider; local-only processing requires a local model and voice path.

[![Stars](https://img.shields.io/github/stars/codeWithNitish01/OpenUltron?style=social)](https://github.com/codeWithNitish01/OpenUltron/stargazers)
[![License](https://img.shields.io/badge/license-Apache%202.0-green)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%E2%80%933.13-blue)](pyproject.toml)
[![Local-first](https://img.shields.io/badge/local--first-127.0.0.1%20only-red)](#privacy-and-security)
[![Built on OpenJarvis](https://img.shields.io/badge/built%20on-OpenJarvis%20(Stanford)-8c1515)](https://github.com/open-jarvis/OpenJarvis)

[Quick start](#1-install) · [Linux setup](LINUX_SETUP.md) · [Voice setup](VOICE_CONFIGURATION.md) · [Providers](AI_PROVIDER_CONFIGURATION.md) · [Security](SECURITY.md) · [Credits](#credits-openjarvis)

<img src="assets/ultron-demo.gif" alt="The Ultron neural orb moving through its states: idle, wake word, listening, thinking (easy, normal, hard), using a tool, speaking, done and error" width="560">

</div>

> **Standing on the shoulders of giants.** Open Ultron is built on **[OpenJarvis](https://github.com/open-jarvis/OpenJarvis)**, the local-first personal AI framework by **Jon Saad-Falcon, Avanika Narayan and the team at Stanford's [Hazy Research](https://hazyresearch.stanford.edu/) and [Scaling Intelligence Lab](https://scalingintelligence.stanford.edu/)** ([paper](https://arxiv.org/abs/2605.17172) · [project site](https://openjarvis.stanford.edu/)). All of the agent, memory, skills and eval machinery is theirs. Ultron adds the voice assistant on top. Please go star **[their repo](https://github.com/open-jarvis/OpenJarvis)** too. Full credits [below](#credits-openjarvis).

---

## Why Ultron?

Most "personal" assistants send every word you say to someone else's server and charge you monthly for it. Ultron flips that:

| | Typical cloud assistant | **Open Ultron** |
|---|---|---|
| Cost | Subscription | Depends on the provider, quota, and whether inference is local |
| Speech input | Often cloud based | Browser recognition, local Whisper, or uploaded Groq Whisper clips; each has different privacy and latency |
| Works offline | Usually no | Select Offline in the HUD with Ollama and a local model installed. Automatic mode falls back only before cloud text begins; speech recognition must also use a local engine for fully offline voice. |
| Screen reading | May upload screenshots | Explicitly opt-in sampled frames go to the configured vision provider; preview alone stays in the browser |
| Your name / identity | Sent to the model | **Kept on your PC**, swapped in after the reply |
| Risky actions (send email, shutdown) | Often just happen | **Held until you say "yes"** |
| Open source | No | **Apache 2.0** |

## Features

- 🎙️ **Voice modes.** The HUD supports browser recognition, local Whisper, or completed-clip Groq Whisper; local/native voice capabilities depend on installed models and hardware.
- 🔴 **Floating orb + holographic HUD.** An always-on-top neural orb on your desktop, and a full-screen sci-fi HUD with live transcript at `/ultron`.
- 🧠 **A neural orb that shows its work.** The HUD's core is a live WebGL2 dust cloud: it ripples as you talk, folds tighter the harder Ultron thinks, spins two rings while a tool runs and pulses as it speaks. Open `/ultron?orbdemo` to tour every state; Settings → Core switches back to the classic sphere.
- ⚡ **Streaming replies.** Cloud reply text can stream sentence by sentence; response speed depends on provider and network.
- ☁️ **Cloud brain.** The voice HUD routes the `ultron-free` alias through local [OmniRoute](https://github.com/cheaper-inference/OmniRoute). Provider, quota, and model are configured there.
- 🏠 **Offline chat mode.** The HUD can use local Ollama, cloud OmniRoute, or automatic pre-output fallback. Offline model chat does not invoke model-selected tools; choose local Whisper too if you need offline speech recognition.
- 🧰 **Real tools.** Weather, web search, reminders + morning brief, Google Calendar, Gmail (read + draft), memory, files, clipboard, media keys, open/close apps, browser automation, "what's on my screen".
- 📱 **Telegram bot.** Text or voice notes in, voice replies out, locked to your own chat.
- 🛡️ **Safety built in.** Secret/OTP/card redaction before anything reaches a model, approval gates on side effects, an action log, CSRF + DNS-rebinding protection.
- 🧪 **The whole OpenJarvis framework.** Agents, skills, presets, memory backends, evals and the learning loop are all still here via the `ultron` CLI.

---

## How it fits together

```
 you ──voice──▶ orb / HUD ──▶ Ultron server (127.0.0.1:8000)
                                   │
                                   ├──▶ OmniRoute (127.0.0.1:20128) ──▶ configured cloud provider/model
                                   └──▶ Ollama (127.0.0.1:11434) ── local inference (when configured)
```

The standard local launch binds the app services to loopback. Verify bind settings before exposing a service on your network.

---

## Requirements

| | |
|---|---|
| OS | Windows 10/11, macOS, or Linux for the server and browser HUD. Linux desktop input depends on X11/Wayland setup. |
| Python | 3.11 – 3.13 |
| [uv](https://docs.astral.sh/uv/getting-started/installation/) | Python package manager |
| [Node.js](https://nodejs.org) 22+ | HUD frontend + OmniRoute |
| [Ollama](https://ollama.com/download) | Local models (optional but recommended) |
| [Rust](https://rustup.rs) | Only for the native extension (`--group desktop-native`) |
| A microphone | For voice |

---

## 1. Install

> For a non-interactive / agent-driven PC voice-assistant setup checklist, see [`docs/getting-started/voice-assistant.md`](docs/getting-started/voice-assistant.md).

```bash
git clone https://github.com/codeWithNitish01/OpenUltron.git
cd OpenUltron
uv sync --extra desktop --extra voice --extra ultron-desktop --extra browser --group desktop-native
cd frontend && npm install && cd ..
```

Drop `--group desktop-native` if you do not have Rust installed; everything still works, a little slower.

---

## 2. Optional local LLM (Ollama)

1. Install Ollama from [ollama.com/download](https://ollama.com/download), then install the loopback-only user service:

   ```bash
   ./scripts/install-ollama-user-service.sh
   ```

2. Pull a model suitable for your machine (hardware needs and tool support vary):

   ```bash
   ollama pull qwen3.5:2b
   ```

3. Check it answers:

   ```bash
   ollama run qwen3.5:2b "Say hi in five words"
   ```

Open HUD Settings → **AI provider mode** to choose Cloud, Offline, or Automatic. See [OLLAMA_SETUP.md](OLLAMA_SETUP.md) for service and verification steps. Local inference can be slower on CPU; this host's Iris Xe was not selected by Ollama.

---

## 3. Configure your cloud provider

Ultron's voice HUD sends chat through OmniRoute. In the current Linux setup the selected provider is Groq; other providers can be configured in OmniRoute.

1. Create a key in the provider account you intend to use.
2. Add it in OmniRoute's provider settings at `http://127.0.0.1:20128`.
3. Keep it out of Ultron chat, browser storage, source files, screenshots, and URLs.

**Optional second provider: OpenRouter.** Sign in at [openrouter.ai](https://openrouter.ai), open **Keys** → **Create Key** (starts with `sk-or-`). Models whose name ends in `:free` cost nothing. Having two providers means one being rate-limited does not stop Ultron.

> Provider prices, limits, and model availability can change. Check the provider dashboard before relying on a model or quota.

---

## 4. OmniRoute model router

OmniRoute is a local OpenAI-compatible gateway. Ultron sends voice-HUD chat to the `ultron-free` alias; the selected provider/combo behavior is configured in OmniRoute.

1. Install and start it:

   ```bash
   npm install -g omniroute
   omniroute --no-open
   ```

   Keep the gateway bound to `127.0.0.1` for local use.

2. Open the dashboard at **http://127.0.0.1:20128**.
3. Under providers, configure Groq or the provider you choose. The provider's current billing and model limits apply.
4. Create or select a model route named exactly **`ultron-free`**.
5. Keep client API-key auth **off** only for a loopback-only local setup. Ultron calls OmniRoute from the same machine without a key.

> **Keep OmniRoute's storage key stable.** OmniRoute encrypts saved provider keys. Put a fixed `STORAGE_ENCRYPTION_KEY` in `~/.omniroute/.env` (any long random string, e.g. `openssl rand -hex 32`). Without it, your saved keys become unreadable after a restart.

Using a different combo name? Set `OMNIROUTE_MODELS=<name>`.

---

## 5. Your keys file

Create `~/.openjarvis/cloud-keys.env` only for backend integrations that explicitly read it. Voice-HUD provider keys belong in OmniRoute's provider settings; they are not entered in the Ultron chat.

```ini
# Voice-HUD provider credentials are stored in OmniRoute, not here.

# Optional: your name. Swapped in on THIS PC only, never sent to a cloud model.
ULTRON_CREATOR=YourName

# Optional: Telegram bot (get a token from @BotFather)
TELEGRAM_BOT_TOKEN=

# Optional: Gmail read + draft (use a Google "App password", not your real password)
GMAIL_ADDRESS=
GMAIL_APP_PASSWORD=

# Optional: Google Calendar secret iCal URL (Calendar settings → "Secret address in iCal format")
GOOGLE_CALENDAR_ICS=

# Optional tuning
ULTRON_HOME_CITY=
# Configure local engine settings separately; see OLLAMA_SETUP.md.
```

Then set the model in `~/.openjarvis/config.toml`:

```toml
[intelligence]
default_model = "ultron-free"
```

---

## 6. Run it

**Windows (desktop app with the orb):**

```powershell
.venv\Scripts\pythonw.exe -m ultron.ultron_desktop --open
```

or double-click **`Start Ultron.cmd`**. This starts OmniRoute and the Ultron server hidden, shows the tray icon and floating orb, and opens the HUD. Right-click the orb or tray icon for options (mute mic, private offline voice, quit).

**Any OS (server + HUD in the browser):**

```bash
uv run ultron gui
```

Then open **http://localhost:5173/ultron**.

**Talk to it:** enable the microphone in the HUD and speak. Wake-word behavior depends on the selected listener; browser HUD recognition and the native desktop listener have different capabilities.

> Only one listener runs at a time. While the HUD's mic is on, the floating orb pauses itself so you are not answered twice. Turn the HUD mic off (or close it) and the orb resumes within ~8 seconds.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Orb doesn't react to "Ultron" | A HUD tab is listening (see the note above), or the wrong mic is picked. Check `~/.openjarvis/desktop.log` for `Listening on …` and `Wake check:` lines. |
| "Network error" opening the HUD | Vite listens on `localhost` (IPv6 on some PCs). Use `http://localhost:5173`, not `127.0.0.1`. |
| Empty replies from Nemotron | Leave `OMNIROUTE_REASONING` unset (default `none`). Reasoning mode spends the whole reply on hidden thinking. |
| Provider keys "expired" after restart | Set a fixed `STORAGE_ENCRYPTION_KEY` in `~/.omniroute/.env` and re-enter the keys once. |
| Slow first local reply | Normal: the model loads into memory once (10–20 s), then stays warm. |
| `ultron gui` won't start after an update | Close any open `ultron chat` window (it locks `ultron.exe`) and run `uv sync` again. |

Logs: `~/.openjarvis/desktop.log` (orb) and `~/.openjarvis/server.log` (server).

---

## Privacy and security

- **Choose where data goes.** Cloud chat, browser recognition, Groq clip transcription, and opt-in screen analysis can send data to their selected provider. Local inference/speech requires local models and explicit setup.
- **Secrets are redacted** (API keys, OTPs, card numbers) from tool results before anything reaches a cloud model.
- **Your name stays local.** The creator name is inserted on your PC after the reply comes back.
- **Side effects need your "yes".** Sending email, power actions, moving files and similar are held until you confirm.
- **Localhost only,** with Origin + Host checks on every Ultron route (CSRF and DNS-rebinding protection).
- Screen preview alone stays in the browser. When frame analysis is separately enabled, sampled frames go to the configured vision provider.

See [SECURITY.md](SECURITY.md) for current controls and limitations. Feature evidence is in [FEATURE_STATUS.md](FEATURE_STATUS.md); the phase plan is in [IMPROVEMENT_ROADMAP.md](IMPROVEMENT_ROADMAP.md).

---

## The framework underneath

Everything from OpenJarvis is still available through the `ultron` CLI:

```bash
uv run ultron                     # chat in the terminal
uv run ultron init --preset deep-research --force
uv run ultron ask "Summarize this repo"
uv run ultron doctor              # check your setup
```

Presets (`morning-digest-*`, `deep-research`, `code-assistant`, `scheduled-monitor`, `chat-simple`), skills, memory, agents and evals are documented in [`docs/`](docs/).

## Contributing

```bash
uv sync --extra dev
uv run pytest tests/ -q
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Good first contributions: new wake-word variants, more instant commands, macOS/Linux support for the desktop orb, translations, new voices.

## Roadmap

- [ ] One-click Windows installer
- [ ] macOS + Linux desktop orb
- [ ] Custom wake words from the settings drawer
- [ ] Ultron logo and artwork (the image assets still carry upstream branding)
- [ ] More free providers in the default OmniRoute combo

## FAQ

**Is it really free?** Local inference does not incur per-request provider charges after the model is downloaded. Hosted provider prices, quotas, and free tiers vary; check the provider's current terms.

**Does it need a GPU?** No. Ollama can run on the CPU; speed depends on model size and hardware. Ultron does not assume that Iris Xe or every other integrated GPU is supported for inference.

**Is my voice sent to the cloud?** No. The wake word and speech-to-text run locally. Only the text of your question goes to the cloud model, and only if you configured one.

**Why "Ultron"?** A villain-red take on the personal assistant. The `openjarvis` import name is kept so upstream updates still merge cleanly.

---

<div align="center">

**If Ultron is useful to you, a ⭐ helps other people find it.**

[![Star History](https://api.star-history.com/svg?repos=codeWithNitish01/OpenUltron&type=Date)](https://star-history.com/#codeWithNitish01/OpenUltron&Date)

</div>

---

## Support Ultron

Ultron is free and always will be. If it saves you time and you'd like to say thanks, you can send a tip in **USDT on the Ethereum network (ERC-20)**:

<div align="center">

<img src="assets/donate-usdt-erc20.png" alt="QR code for the USDT (ERC-20) donation address" width="200">

`0x0FCC9898c5b9a3AC2961a05bAcd983405F3Bc584`

</div>

> **Send only USDT or ETH on the Ethereum network (ERC-20) to this address.** Tokens sent on another network (Tron/TRC-20, BNB Chain/BEP-20, and so on) can't be recovered. A ⭐ is just as welcome.

---

## Credits: OpenJarvis

Open Ultron would not exist without **[OpenJarvis](https://github.com/open-jarvis/OpenJarvis)**, created and owned by the **[open-jarvis](https://github.com/open-jarvis)** organization and developed at Stanford's **[Hazy Research](https://hazyresearch.stanford.edu/)** and **[Scaling Intelligence Lab](https://scalingintelligence.stanford.edu/)** ([Stanford SAIL](https://ai.stanford.edu/)), as part of the [Intelligence Per Watt](https://www.intelligence-per-watt.ai/) research initiative.

**OpenJarvis authors:** Jon Saad-Falcon, Avanika Narayan, Robby Manihani, Tanvir Bhathal, Herumb Shandilya, Hakki Orhun Akengin, Gabriel Bo, Andrew Park, Matthew Hart, Caia Costello, Chuan Li, Christopher Ré and Azalia Mirhoseini.

**What comes from OpenJarvis:** the framework itself: the engine layer (Ollama, vLLM, cloud engines), agents, tools and registries, memory and storage backends, skills, connectors, channels, presets, the eval suite, the learning loop, the Rust security crates, the CLI and the base web/desktop UI.

**What Open Ultron adds:** the voice assistant layer: desktop orb and tray app, offline "Ultron" wake word, the holographic HUD, the OmniRoute cloud route and optional Ollama local fallback, the assistant brain and its tools (PC, browser, desktop control, reminders, calendar, Gmail, screen reading), the Ultron voice, Telegram voice notes, secret redaction for assistant tool output, and telemetry removal.

Open Ultron is a derivative work used under the [Apache License 2.0](LICENSE); the original copyright notice is kept and attribution is in [NOTICE](NOTICE). Project site: [openjarvis.stanford.edu](https://openjarvis.stanford.edu/). If you use the framework in research, please cite the original paper:

```bibtex
@misc{saadfalcon2026openjarvispersonalaipersonal,
      title={OpenJarvis: Personal AI, On Personal Devices},
      author={Jon Saad-Falcon and Avanika Narayan and Robby Manihani and Tanvir Bhathal and Herumb Shandilya and Hakki Orhun Akengin and Gabriel Bo and Andrew Park and Matthew Hart and Caia Costello and Chuan Li and Christopher Ré and Azalia Mirhoseini},
      year={2026},
      eprint={2605.17172},
      archivePrefix={arXiv},
      primaryClass={cs.LG},
      url={https://arxiv.org/abs/2605.17172},
}
```

Ultron is an independent project and is not affiliated with or endorsed by the OpenJarvis authors, NVIDIA, OpenRouter or OmniRoute.

## License

[Apache 2.0](LICENSE)
