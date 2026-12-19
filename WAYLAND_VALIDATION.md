# Ultron Phase 2 — Physical GNOME Wayland Validation Checklist

**Target Reference Hardware**: Intel Core i7-1185G7 · 32 GB RAM · Intel Iris Xe Graphics · Linux GNOME (Wayland)  
**Purpose**: Validate every Phase 2 Real-Time Desktop Vision & Computer Use capability on your physical Linux host after pairing `local_agent/ultron_linux_agent.py` with the Ultron Companion UI.

---

## 1. Prerequisites on Your Linux Host

Verify required system packages on Ubuntu / Fedora / Arch GNOME Wayland:

```bash
# Screen capture & OCR (English + Tamil)
which gnome-screenshot grim tesseract
tesseract --list-langs | grep -E 'eng|tam'

# Accessibility (AT-SPI) & Python resize helper
python3 -c "import pyatspi; print('pyatspi OK')"
python3 -c "from PIL import Image; print('Pillow OK')"

# Input automation (Wayland ydotool daemon must be running)
which ydotool wl-copy wl-paste playerctl brightnessctl loginctl
systemctl --user status ydotool || pgrep -a ydotoold
```

Start the local Linux desktop agent on loopback (`127.0.0.1` only):

```bash
python3 local_agent/ultron_linux_agent.py
```

Copy the one-time Bearer pairing token printed to the terminal, open Ultron `/companion` → **Linux Bridge**, and pair `http://127.0.0.1:47821`.

---

## 2. 15-Point Physical Validation Matrix

Record **PASS**, **FAIL**, or **BLOCKED** (with notes) for each test case on your physical desktop:

| # | Test Case | Steps on Physical Linux Host | Expected Result | Status |
| --- | --- | --- | --- | --- |
| 1 | **Local Agent Connection & Disconnection** | Pair `127.0.0.1:47821` with printed token, then click **Disconnect**. | Session transitions `Disconnected → Connecting → Connected`, then back to `Disconnected`. `Can control desktop` toggles `Yes (Local Agent)` ↔ `No (Browser-Only)`. | `[ ]` |
| 2 | **Screen Permission Prompt & Grant** | Click **Share Window / Screen** in Live Screen Awareness and approve GNOME portal / browser picker. | Session transitions through `Permission required` → `Screen sharing active`; `Can see screen: Yes (Fresh)`. | `[ ]` |
| 3 | **Screen Permission Denial** | Click **Share Window / Screen** and cancel/deny the prompt. | Session returns cleanly to non-sharing state, `Can see screen: No`, `Allow Gemini Vision` unchecked, zero frames kept in memory. | `[ ]` |
| 4 | **Full-Screen & Selected-Window Capture** | Switch scope dropdown between `Full Screen` and `Selected Window`, click **GNOME Capture** for each. | Frame renders downscaled (`<= 1024px` wide); capture mode updates cleanly without lag on Intel Iris Xe. | `[ ]` |
| 5 | **Identical-Frame Deduplication & Intervals** | Set interval to `5s` on a static desktop for 15 seconds. | `skippedIdenticalFrames` counter increments while `processedFrames` stays flat; CPU stays low. | `[ ]` |
| 6 | **Tesseract OCR Extraction (`eng+tam`)** | Open a page containing English and Tamil text and run **OCR Screen (EN+TA)** in Linux Bridge. | Extracted text appears cleanly in Smart Screen Reader and is quarantined as `<untrusted_data>` before any LLM call. | `[ ]` |
| 7 | **GNOME AT-SPI Accessibility Tree Inspection** | Open GNOME Settings or a text editor and click **Inspect AT-SPI**. | Structured controls (`app`, `role`, `name`, `x`, `y`) are returned from `pyatspi`. | `[ ]` |
| 8 | **4-Tier Semantic Element Targeting** | Search `"Save"` or `"Settings"` in **Locate Target** (`TaskExecutionPanel`). | Reports Tier 1 (`Accessibility Tree`) when available, displays confidence %, intended action, safety, and approval requirement. | `[ ]` |
| 9 | **Low-Confidence Clarification Guard** | Search an ambiguous or non-existent target (e.g., `"Unknown Icon"`). | `needsClarification` warning displays; Ultron refuses to click blindly and asks for confirmation/clarification. | `[ ]` |
| 10 | **Keyboard Typing, Shortcuts & Scroll (`ydotool`)** | Open a scratch text editor, run `type_text`, `press_key` (`["Ctrl", "a"]`), and `scroll_screen` (`down`, `3`) via approval flow. | Medium-risk actions pause in **Action Confirmations** with SHA-256 parameter hash; after **Approve Once**, `ydotool` executes cleanly. | `[ ]` |
| 11 | **Click / Double-Click / Right-Click Execution** | Locate a safe button semantically and approve `click_element`. | Cursor moves and clicks target reliably; verification result reports success. | `[ ]` |
| 12 | **Stale-Frame Guard** | Wait > 15s after last capture without refreshing, then attempt a visual click tool with `requireFreshScreen: true`. | Server blocks execution with `409 stale_screen` and instructs fresh capture before clicking. | `[ ]` |
| 13 | **Immediate Cancellation & Zero Stuck Keys** | Start a multi-step task (`Open the browser and search for my project documentation.`) and press **STOP (Esc)** or `Ctrl+Shift+X` mid-flight. | Active stream & pending approvals cancel immediately, local agent `stop_all()` increments generation and releases modifier keys/mouse buttons cleanly. | `[ ]` |
| 14 | **Manual Takeover During Automation** | With **Co-Pilot On**, move/click mouse or press a key while a task is active, or click **Take Over**. | Session immediately switches to `Paused`, `Can control desktop` flips to `No`, and conflicting automated steps pause until **Resume**. | `[ ]` |
| 15 | **End Session Memory Release & Browser-Only Fallback** | Click **End Session**, then disconnect Local Agent and click **Read Clipboard** or **Lock Desktop Screen**. | Temporary frames/OCR clear from RAM immediately; browser-only mode honestly reports `requires_local_agent` instead of faking execution. | `[ ]` |

---

## 3. Resource & Thermal Check (i7-1185G7 / 32 GB RAM / Iris Xe)

While running a 5-minute session at `5s` capture interval:
- Verify `ultron_linux_agent.py` RSS stays bounded (single frame in memory; no growing temporary files in `/tmp`).
- Verify `POST /v1/companion/vision/analyze` returns `403` whenever **Allow Gemini Vision** is unchecked.
- Verify no tokens or secrets appear in terminal logs or `/v1/companion/history`.
