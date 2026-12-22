# ULTRON Real-World Reliability & Self-Healing System (RRS) — Host Validation Guide

Target host: **Ubuntu 26.04.1 LTS (GNOME Wayland, Dell Latitude 5520)**  
Target repo: **`~/Documents/OpenUltron-Complete-Source`**

> **Important**: All automated tests executed in the build container validate logic, security gates, API auth, redaction, rollback semantics, and frontend compilation. Hardware, Wayland, systemd, microphone/audio, and live AI provider tests **MUST** be executed on your actual Ubuntu host before treating the system as production-ready.

## 1. Pre-Flight Safety Checks

Never touch or commit:
- `.env`
- `~/.config/ultron/secrets.env`
- `openultron-ydotoold.service`
- `src/ultron/`
- `scripts/start-ultron-linux.sh`

Run inside `ultron_reliability_migration/`:
```bash
bash preflight.sh ~/Documents/OpenUltron-Complete-Source
bash install.sh --dry-run ~/Documents/OpenUltron-Complete-Source
```

## 2. Additive Installation

```bash
bash install.sh ~/Documents/OpenUltron-Complete-Source
bash verify.sh ~/Documents/OpenUltron-Complete-Source
```

If anything looks wrong, revert cleanly:
```bash
bash rollback.sh ~/Documents/OpenUltron-Complete-Source
```

## 3. Pending Ubuntu Host Verification Checklist

Run these checks on your Dell Latitude 5520 after installing:

1. **Local Linux Agent & Health Diagnostics**:
   - Confirm `http://127.0.0.1:47821/v1/health` returns `"ok": true`.
   - Open `/reliability` in the ULTRON UI and click **Run Diagnostics**.
   - Verify `local_agent` shows `HEALTHY` and `ydotool` shows `HEALTHY` with `/run/openultron-ydotoold/1000.sock`.
2. **Real AI Provider Failover**:
   - Temporarily test with an unavailable primary provider (do not print keys) and confirm `PROVIDER_UNAVAILABLE` diagnosis recommends `provider_failover`.
3. **Wayland Perception & State Mismatch**:
   - Trigger a screen change between observation and action and confirm `DESKTOP_STATE_MISMATCH` triggers re-observation instead of blind clicks.
4. **Audio & Voice Commands (English / Tamil / Tanglish)**:
   - Test `"Check system health"`, `"சிஸ்டம் ஹெல்த் check"`, `"Why did the task fail?"`, `"ஏன் fail ஆச்சு"`, `"Try recovering"`, `"மறுபடியும் try பண்ணு"`, `"Stop the current task"`, and `"Undo the last reversible change"`.
5. **Mutating Retry Protection & Rollback Verification**:
   - Trigger a failed file-patch task and confirm **Retry Operation** is blocked (`HTTP 409`).
   - Run a reversible file-patch task, then click **Request Rollback** and confirm status reports `fully_rolled_back` and file content is restored byte-for-byte.
6. **Redacted Export Audit**:
   - Click **Export Redacted Report** and confirm the downloaded JSON contains zero API keys (`AIza...`, `nvapi-...`), zero `ULTRON_AGENT_TOKEN` values, zero env dumps, and zero raw screenshots.
7. **Restart & Service Persistence**:
   - Restart ULTRON backend (`server.ts`) and verify `openultron-ydotoold.service` remains healthy and unmodified.
