# Voice configuration

Ultron has distinct input, reasoning, and output paths. Select each in the HUD Settings and understand where data travels.

| Setting | What it does | Network/latency |
|---|---|---|
| Browser recognition | Browser `SpeechRecognition` produces live interim/final text. | Usually uses the browser vendor's service; requires network/provider support. |
| Groq Whisper | Records one utterance and uploads it after silence endpointing. | Cloud upload and Groq quota; not direct audio-token streaming. |
| Local Whisper | Uses the local speech API/backend when installed. | Can work offline after model/runtime download; initial setup and transcription cost CPU/RAM. |
| Ultron voice | Server-generated Ultron voice. | Local server path; verify voice package/device availability. |
| Browser TTS | Browser speech synthesis. | Voice availability depends on OS/browser; some voices may be remote. |
| Kokoro | Local TTS backend where installed. | Model/runtime required; can have a longer first-sentence delay. |

## HUD voice controls

- Mic activation requires explicit browser permission.
- The `Pause before Ultron answers` setting controls the endpoint delay; the default has been reduced to 0.9 seconds. A saved legacy 1.6-second default migrates to 0.9 seconds; other saved values remain as chosen.
- Sensitivity changes the local RMS endpoint detector used by recorder-based paths.
- Barge-in can interrupt an active spoken reply when the recognizer detects the user's speech.
- The HUD tracks cumulative Web Speech result indices to avoid re-submitting old final text.

## Provider limits

The Groq Whisper integration uploads completed clips. It must not be described as always-on direct audio-token streaming. Actual microphone quality, browser recognition support, and TTS playback must be verified on the target device. See the [TEST_REPORT.md](TEST_REPORT.md) for the current evidence.
