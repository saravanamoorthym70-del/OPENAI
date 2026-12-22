# Security Audit Summary — Visual OS Agent

## Scope & Environment Note
This audit was executed inside the isolated Linux cloud workspace (`4.19.0-gvisor`), without direct access to `~/Documents/OpenUltron-Complete-Source`, GNOME Wayland, or `openultron-ydotoold.service`. All automated checks passed in the cloud workspace; host-level checks remain pending on the Ubuntu laptop (`HOST_VALIDATION.md`).

## Issues Found & Fixed
1. **Chained command confirmation bypass (`server/skydiveRouter.ts`)**: Commands such as `"open calculator and then delete the file notes.txt"` or `"open github && rm -rf /tmp/test"` could trigger Step 2 desktop dispatch before the high-risk gate ran. Fixed by moving a pre-dispatch chained & unparsed high-risk gate ahead of Step 2 while keeping single parsed destructive tools on their parameter-bound SHA-256 approval gate.
2. **Alternate wording bypass (`server/intentRouter.ts`)**: Expanded high-risk phrase matching to catch indirect/alternate wording (`email <recipient>`, `remove all files`, `hit send`, `place order`, `run this script`, `git push --force`, `chmod`, `curl | sh`, `apt install/remove`, `killall`, `drop table`, `truncate`).
3. **Sensitive drag-and-drop & click-label bypass (`server/safety.ts`)**: `drag_and_drop` returned auto-allow unconditionally even when `label` referenced Trash/Delete/Payment, and click risk gating checked only `args.target` instead of also checking `args.label`. Fixed both checks before `NAVIGATE_TOOLS` auto-allow.
4. **Cross-user task context isolation (`server/skydiveRouter.ts`)**: Scoped shared task contexts by `(userId, sanitized conversationId)`, rejected invalid conversation IDs, stripped control characters from `extracted_text`, and cleared `extracted_text` and `last_grounding` on `/stop`.
5. **Strict input validation (`server/skydiveRouter.ts`, `local_agent/ultron_linux_agent.py`)**: Eliminated `Number(null)`/`Number("")` coercion to `0` on `/api/skydive/ground`, rejected non-string `/api/skydive/pacing` modes, validated finite `screen_width`/`screen_height` and `threshold_px` (`10..2000`), and clamped normalized overlay extents so `x + w <= 1.0` and `y + h <= 1.0`.
6. **Frame buffer RAM cap & emergency stop cleanup (`local_agent/ultron_linux_agent.py`)**: Added per-frame (4 MiB) and total (16 MiB) byte caps, stream thread ownership ID to prevent stop/restart races, single screen-resolution lookup per drag, cancel-aware waits in `drag_and_drop` and `verify_frame_change`, mid-drag cancellation checks before every HID step, and buffer/highlight clearing on `stop_all()`.

## Verified Automated Checks (Cloud Environment)
- `npx tsx --test server/*.test.ts`: **105/105 passed**
- `PYTHONPATH=local_agent python3 -m unittest local_agent/test_agent.py`: **35/35 passed**
- `python3 -m py_compile local_agent/ultron_linux_agent.py src/ultron/server/skydive_routes.py`: **PASS**
- Application build & TypeScript lint: **PASS**
- Read-only `bun audit`: 4 existing transitive notices (3 moderate, 1 low in `vite-plugin-pwa`/`katex`/`minimatch`; no critical/high findings, no dependency changes made).

## Micro-Benchmarks (Cloud Container)
- `map_normalized_coords`: ~0.038 ms/call
- `record_grounding_highlight`: ~0.190 ms/call
- 8 × 100 KB frame hashing + ring buffering: 5.36 ms (peak heap 796.6 KB)
- `stop_all()` cleanup latency: 5.69 ms (frame buffer cleared to 0)
