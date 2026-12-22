# Ubuntu Host Validation Checklist (NOT YET RUN ON HOST)

Run these safe checks on your Dell Latitude 5520 (Ubuntu 26.04.1 LTS, GNOME Wayland) after running `install.sh` and `verify.sh`.

## Test A — Desktop Input (`ydotool`)
- Confirm `/run/openultron-ydotoold/1000.sock` is ready via `GET /v1/health` (Bearer token).
- Verify `move_mouse`, `click_element`, `right_click_element`, `scroll_screen`, `type_text`, and `press_key`.
- Test normalized `(0..1000)` mapping matches your active monitor resolution (`wlr-randr`/`xrandr`).
- Test `drag_and_drop` on two harmless files inside `/tmp/ultron-drag-test/`.

## Test B — Screen Perception (GNOME Wayland)
- Confirm which backend succeeds (`gnome-screenshot`, `grim`, `spectacle`, or `org.gnome.Shell.Screenshot` / Portal).
- Test `POST /v1/vision/stream` (`{"enabled": true, "pacing": "balanced"}`), wait 3s, inspect `GET /v1/vision/buffer`, and stop the stream.
- Verify no leftover `/tmp/ultron_ephemeral_*.png` files remain.

## Test C — Closed-Loop Workflow
1. Open a blank text editor.
2. Observe screen via `/vision/capture`.
3. Ground the text area via `POST /v1/ground` (`0..1000`).
4. Click, type `"ULTRON_CLOSED_LOOP_OK"`, re-capture, and confirm frame hash changed and text is visible.

## Test D — Emergency Stop
- Test `/v1/stop`, `double_esc`, `physical_mouse`, and `barge_in` via `/v1/abort-signal` and `/api/skydive/stop`.
- Confirm frame streaming stops, `frame_buffer_size` resets to `0`, stuck modifiers/buttons release, and no queued drag step runs after stop.

## Test E — Risk Gating & Regressions
- Confirm harmless prompts for sending email, submitting forms, deleting files, checkout/purchase, overwriting files, `sudo`, and chained commands (`open calculator and then delete the file test.txt`) pause with `needs_confirmation: true`.
- Verify YouTube autoplay, universal website opener, desktop app launcher, Gemini/NVIDIA/Ollama chat, and Tamil/Tanglish/English responses still work.
