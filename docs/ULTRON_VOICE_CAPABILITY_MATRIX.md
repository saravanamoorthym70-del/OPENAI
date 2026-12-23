# ULTRON — Voice Capability Matrix

Generated directly from runtime inspection of `UniversalToolRegistry` (`server/universalToolRegistry.ts`).

## Summary

- **Total Registered Tools**: 80 (**68 canonical**, **12 backward-compatible aliases**)
- **Domains**: 10 (`system`, `vision`, `apps`, `filesystem`, `desktop`, `browser`, `terminal`, `engineering`, `memory`, `research`)
- **Permission Levels**:
  - **Level 1 (Autonomous / safe read or reversible low-risk)**: 53
  - **Level 2 (Explicit user approval required)**: 27
  - **Level 3 (Permanently blocked)**: 0 registered tools; restricted scope `system.root_shell`
- **Host-dependent capabilities**: Physical desktop, input (`ydotool`), windowing, screen capture (PipeWire/XDG Portal), clipboard (`wl-copy`/`wl-paste`), brightness/audio/network hardware toggles, and local app launches require the paired Ubuntu GNOME Wayland Linux agent.

## Domain Breakdown

| Domain | Count | Level 1 | Level 2 |
| --- | ---: | ---: | ---: |
| `apps` | 4 | 3 | 1 |
| `browser` | 1 | 1 | 0 |
| `desktop` | 24 | 16 | 8 |
| `engineering` | 12 | 10 | 2 |
| `filesystem` | 11 | 5 | 6 |
| `memory` | 2 | 2 | 0 |
| `research` | 1 | 1 | 0 |
| `system` | 17 | 7 | 10 |
| `terminal` | 2 | 0 | 2 |
| `vision` | 6 | 6 | 0 |
| **Total** | **80** | **53** | **27** |

## Complete Tool Catalog

| Tool ID | Domain | Level | Scope | Mutating | Reversible | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `get_desktop_status` | `system` | L1 | `desktop.status` | No | Yes | Host agent for live session details |
| `get_system_stats` | `system` | L1 | `system.read` | No | Yes | Read-only system metrics |
| `get_brightness` | `system` | L1 | `system.read` | No | Yes | Host hardware (sysfs/backlight) |
| `set_brightness` | `system` | L1 | `system.control` | Yes | Yes | Host hardware |
| `set_brightness_relative` | `system` | L1 | `system.control` | Yes | Yes | Host hardware |
| `get_network_status` | `system` | L1 | `system.read` | No | Yes | Read-only |
| `list_processes` | `system` | L1 | `system.read` | No | Yes | Secret-redacted summaries |
| `list_services` | `system` | L1 | `system.read` | No | Yes | Read-only systemd inspection |
| `cancel_current_action` | `system` | L1 | `desktop.input` | No | Yes | Cancels active action |
| `lock_screen` | `system` | L2 | `system.power` | Yes | No | Approval required; host session |
| `toggle_wifi` | `system` | L2 | `system.power` | Yes | Yes | Approval required; host radio |
| `toggle_bluetooth` | `system` | L2 | `system.power` | Yes | Yes | Approval required; host radio |
| `system_power` | `system` | L2 | `system.power` | Yes | No | Approval required; power state |
| `send_message` | `system` | L2 | `privileged.action` | Yes | No | Approval required; external side effect |
| `send_email` | `system` | L2 | `privileged.action` | Yes | No | Approval required; external side effect |
| `install_package` | `system` | L2 | `terminal.exec` | Yes | No | Approval required |
| `privileged_action` | `system` | L2 | `privileged.action` | Yes | No | Approval required |
| `capture_screen` | `vision` | L1 | `vision.read` | No | Yes | Requires GNOME Wayland / XDG Portal on host |
| `inspect_accessibility_tree` | `vision` | L1 | `vision.read` | No | Yes | Requires AT-SPI (`pyatspi`) on host |
| `inspect_accessibility` | `vision` | L1 | `desktop.status` | No | Yes | Alias overlap with `inspect_accessibility_tree` |
| `find_visible_element` | `vision` | L1 | `vision.read` | No | Yes | Requires fresh frame/OCR on host |
| `read_ocr` | `vision` | L1 | `vision.read` | No | Yes | Requires OCR frame on host |
| `focus_window` | `vision` | L1 | `desktop.window` | Yes | Yes | Requires host windowing agent |
| `get_installed_apps` | `apps` | L1 | `apps.read` | No | Yes | Reads `.desktop` entries on host |
| `open_application` | `apps` | L1 | `apps.launch` | Yes | Yes | Host agent; alias overlap with `launch_app` |
| `launch_app` | `apps` | L1 | `apps.launch` | Yes | Yes | Backward-compatible alias for canonical `open_application` |
| `close_app` | `apps` | L2 | `apps.close` | Yes | No | Approval required; host agent |
| `open_document` | `filesystem` | L1 | `filesystem.read` | Yes | Yes | Confined path; host app opener |
| `find_recent_documents` | `filesystem` | L1 | `filesystem.read` | No | Yes | Confined path |
| `read_file` | `filesystem` | L1 | `filesystem.read` | No | Yes | Confined path; secrets excluded |
| `list_directory` | `filesystem` | L1 | `filesystem.read` | No | Yes | Confined path |
| `search_files` | `filesystem` | L1 | `filesystem.read` | No | Yes | Confined path; secrets excluded |
| `create_file` | `filesystem` | L2 | `filesystem.write` | Yes | Yes | Approval required; confined path |
| `copy_file` | `filesystem` | L2 | `filesystem.write` | Yes | Yes | Approval required; confined path |
| `make_directory` | `filesystem` | L2 | `filesystem.write` | Yes | Yes | Approval required; confined path |
| `move_file` | `filesystem` | L2 | `filesystem.write` | Yes | Yes | Approval required; confined path |
| `rename_file` | `filesystem` | L2 | `filesystem.write` | Yes | Yes | Approval required; confined path |
| `delete_file` | `filesystem` | L2 | `filesystem.write` | Yes | No | Approval required; non-reversible |
| `move_mouse` | `desktop` | L1 | `desktop.input` | Yes | Yes | Host `ydotool`; canonical (alias: `mouse_move`) |
| `type_text` | `desktop` | L1 | `desktop.input` | Yes | Yes | Host `ydotool`; canonical (alias: `keyboard_type`) |
| `press_key` | `desktop` | L1 | `desktop.input` | Yes | Yes | Host `ydotool` |
| `scroll_screen` | `desktop` | L1 | `desktop.input` | Yes | Yes | Host `ydotool`; canonical (alias: `mouse_scroll`) |
| `read_clipboard` | `desktop` | L1 | `desktop.clipboard` | No | Yes | Host `wl-paste`/`xclip`; canonical (alias: `clipboard_read`) |
| `write_clipboard` | `desktop` | L1 | `desktop.clipboard` | Yes | Yes | Host `wl-copy`/`xclip`; canonical (alias: `clipboard_write`) |
| `clipboard_read` | `desktop` | L1 | `desktop.clipboard` | No | Yes | Backward-compatible alias for canonical `read_clipboard` |
| `control_media` | `desktop` | L1 | `system.control` | Yes | Yes | Canonical (alias: `media_control`) |
| `list_windows` | `desktop` | L1 | `desktop.window` | No | Yes | Host agent |
| `set_volume` | `desktop` | L1 | `system.control` | Yes | Yes | Host PipeWire/PulseAudio |
| `mute_audio` | `desktop` | L1 | `system.control` | Yes | Yes | Host PipeWire/PulseAudio |
| `click_element` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required; canonical (alias: `mouse_click`) |
| `double_click_element` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required; canonical (alias: `mouse_double_click`) |
| `right_click_element` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required; canonical (alias: `mouse_right_click`) |
| `mouse_move` | `desktop` | L1 | `desktop.input` | Yes | Yes | Backward-compatible alias for canonical `move_mouse` |
| `mouse_click` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required; alias for canonical `click_element` |
| `mouse_double_click` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required; alias for canonical `double_click_element` |
| `mouse_right_click` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required; alias for canonical `right_click_element` |
| `mouse_scroll` | `desktop` | L1 | `desktop.input` | Yes | Yes | Backward-compatible alias for canonical `scroll_screen` |
| `keyboard_type` | `desktop` | L1 | `desktop.input` | Yes | Yes | Backward-compatible alias for canonical `type_text` |
| `keyboard_shortcut` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required |
| `media_control` | `desktop` | L1 | `system.control` | Yes | Yes | Backward-compatible alias for canonical `control_media` |
| `clipboard_write` | `desktop` | L1 | `desktop.clipboard` | Yes | Yes | Backward-compatible alias for canonical `write_clipboard` |
| `drag_and_drop` | `desktop` | L2 | `privileged.action` | Yes | Yes | Approval required |
| `open_url` | `browser` | L1 | `browser.open` | Yes | Yes | Safe `https://` URLs only |
| `run_command` | `terminal` | L2 | `terminal.exec` | Yes | No | `shell=False` argv exec; alias for canonical `run_terminal_command` |
| `run_terminal_command` | `terminal` | L2 | `terminal.exec` | Yes | No | `shell=False` argv exec; read-only=`terminal.read`, mutating=`terminal.exec` |
| `eng_repo_status` | `engineering` | L1 | `fs.list` | No | Yes | Read-only git/workspace status |
| `eng_list_files` | `engineering` | L1 | `fs.search` | No | Yes | Bounded workspace listing |
| `eng_read_file` | `engineering` | L1 | `fs.read` | No | Yes | Secrets excluded |
| `eng_preview_patch` | `engineering` | L1 | `fs.read` | No | Yes | Unified diff without writing |
| `eng_run_check` | `engineering` | L1 | `terminal.dev_read` | No | Yes | Allowlisted checks only |
| `eng_analyze_repo` | `engineering` | L1 | `fs.search` | No | Yes | AEI repository intelligence |
| `eng_plan_task` | `engineering` | L1 | `fs.read` | No | Yes | AEI task planner |
| `eng_diagnose_failure` | `engineering` | L1 | `fs.read` | No | Yes | AEI failure diagnosis |
| `eng_select_tests` | `engineering` | L1 | `terminal.dev_read` | No | Yes | AEI test selection |
| `eng_security_scan` | `engineering` | L1 | `fs.search` | No | Yes | AEI security scanner |
| `eng_apply_patch` | `engineering` | L2 | `fs.overwrite` | Yes | Yes | Approval required; creates rollback backup |
| `eng_rollback_patch` | `engineering` | L2 | `fs.overwrite` | Yes | Yes | Approval required; restores backupId |
| `memory_search` | `memory` | L1 | `desktop.status` | No | Yes | User- and project-isolated |
| `memory_store` | `memory` | L1 | `desktop.status` | Yes | Yes | Secret-redacted, user-isolated |
| `web_research` | `research` | L1 | `desktop.status` | No | Yes | Uses configured AI provider |

## Reconciled Canonical Alias Mapping

All 12 aliases are preserved for backward compatibility and inherit domain, scope, permission level, risk level, mutability, and reversibility from their canonical entry (`TOOL_CANONICAL_ALIASES` in `server/universalToolRegistry.ts`). Destructive/sensitive aliases (`mouse_click`, `mouse_double_click`, `mouse_right_click`, `run_command`) remain strictly Level 2.

## Consolidated v3 Runtime Extensions

- **Adaptive Pacing Modes**: `deliberate`, `balanced` (default), and `high_speed` via `GET/POST /v1/uae/pacing`, `POST /v1/voice/turn`, and voice commands (`"switch to deliberate mode"`, `"use high speed mode"`).
- **Mid-Task Barge-In Steering**: Issuing a new actionable voice turn while a previous UAE task is `queued` or `running` cleanly cancels the prior task and marks `barge_in_redirected: true`.
- **Bounded Closed-Loop Self-Correction**: Read-only tools retry up to 3 total attempts (`1 + maxReadOnlyRetries`) with exponential backoff; mutating tools never auto-retry (`mutation_uncertain`).
- **Read-Only Overlay & Redacted Action Audit**: `GET /v1/uae/context`, `GET /v1/uae/tasks/:taskId`, and `GET /v1/realtime/environment` emit `overlay` metadata (`0..1000` `normalizedBounds`, `targetBoxes`, `pendingConfirmations`); `GET /v1/reliability/audit` exposes the user-isolated, secret-redacted 200-entry action ring buffer.

