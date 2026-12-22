# UAE Security Summary

- Every tool call must exist in `UniversalToolRegistry` and pass strict input validation.
- Level 3 restricted scopes are always denied even if an approval callback returns true.
- Level 2 mutations pause for single-use hash-bound approval scoped strictly to the requesting user.
- Mutating operations never auto-retry; emergency stop halts all active UAE tasks and terminal jobs for the user.
- Protected paths (`src/ultron/`, `scripts/start-ultron-linux.sh`, `openultron-ydotoold.service`, `.env`, `~/.config/ultron/secrets.env`) are excluded and untouched.
