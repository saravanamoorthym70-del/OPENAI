# Linux setup

Ultron's browser HUD runs on Linux. Full desktop input is OS/session dependent; GNOME Wayland uses `ydotoold`, while X11 can use `xdotool`.

## Install and run

Follow [INSTALLATION.md](INSTALLATION.md), then start with `uv run ultron gui`. The Linux launcher is `scripts/start-ultron-linux.sh`; run `scripts/install-ultron-desktop-icon.sh` once to create the GNOME Applications icon. The launcher finds `uv` on `PATH`, in the sibling Codex tools directory, or in `~/.local/bin`. Keep the backend and OmniRoute bound to loopback.

## Voice

Allow microphone access in the browser when asked. Browser recognition may send audio to its vendor. Groq Whisper uploads a completed speech clip. Local Whisper requires its optional model/runtime to be installed. Ultron does not claim that these modes are equivalent or all offline.

## Desktop controls

For Wayland, install `ydotool` and run `scripts/install-ydotoold-system.sh` once from a normal user terminal. The script uses sudo to install a root-owned daemon and creates a private mode-0600 socket for the current user. The launcher must set `YDOTOOL_SOCKET=/run/openultron-ydotoold/$(id -u).sock`. Do not add the account to the broad `input` group just to make Ultron work.

Check service state:

```bash
systemctl is-active openultron-ydotoold.service
ls -l "/run/openultron-ydotoold/$(id -u).sock"
```

The optional GTK desktop guidance overlay is currently **disabled** after cursor interference; do not enable it until the non-interference redesign and validation are complete.

## Diagnostics

```bash
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8000/v1/ultron/provider-status
```

The provider status route reports local reachability and model names only; it does not prove that a cloud completion will succeed.
