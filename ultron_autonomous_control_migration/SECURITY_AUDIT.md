# ULTRON Autonomous Linux Control — Security Review Summary

## Core Safeguards
- **Three-level permission model**: Safe read-only checks run automatically (Level 1), mutating or sensitive actions require explicit approval or a time-limited grant (Level 2), and high-danger operations like raw root shells or disk wipes are permanently blocked (Level 3).
- **Controlled terminal execution**: Runs explicit executable + argument arrays without spawning a shell, restricts working directories to allowed workspace/home paths, removes sensitive environment variables, redacts secrets from output, enforces timeouts, and kills whole process groups on cancel.
- **File and system tool confinement**: Directory listing, search, copy, and folder creation reject path traversal, symlink escapes, writes to system paths, and access to credential files.
- **Session isolation & audit history**: Permission grants, pending approvals, task history, and cancellation controls are strictly scoped per user session, and audit entries redact secrets before storage.
- **Safe orchestration**: Mutating or terminal steps never auto-retry on failure; only read-only inspection steps may retry. Level 3 scopes are denied even if an approval callback returns true.
- **Server-authoritative UI**: The System Control page displays and updates permissions strictly from live backend responses using an in-memory session token.

## Protected Paths Excluded
This migration never modifies or packages `src/ultron/`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`, `.env`, or `~/.config/ultron/secrets.env`.

## Not Tested on Ubuntu Host
Live GNOME Wayland compositor behavior, `systemd` user/system service states, `ydotool` HID execution, and real Ubuntu desktop launching must be verified on the target host using `HOST_VALIDATION.md`.
