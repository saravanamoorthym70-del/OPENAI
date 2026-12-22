# OpenUltron Visual OS Agent — Ubuntu Migration Package

Additive, checksum-verified migration package containing the audited and hardened Visual OS Agent updates for OpenUltron on Ubuntu 26.04.1 LTS (GNOME Wayland).

## Included Files
- `files/local_agent/ultron_linux_agent.py`
- `files/server/intentRouter.ts`
- `files/server/safety.ts`
- `files/server/skydiveRouter.ts`
- `tests/local_agent/test_agent.py`
- `tests/server/skydiveRouter.test.ts`

## Protected Files (NOT Included / Never Modified)
- `src/ultron/`
- `src/ultron/server/linux_desktop_control.py`
- `scripts/start-ultron-linux.sh`
- `openultron-ydotoold.service`
- `.env`, `~/.config/ultron/secrets.env`, or any credentials / private captures

## Quick Start
1. `./preflight.sh ~/Documents/OpenUltron-Complete-Source`
2. `./install.sh --dry-run ~/Documents/OpenUltron-Complete-Source`
3. `./install.sh ~/Documents/OpenUltron-Complete-Source`
4. `./verify.sh ~/Documents/OpenUltron-Complete-Source`
5. Follow `HOST_VALIDATION.md` on the actual GNOME Wayland desktop.
