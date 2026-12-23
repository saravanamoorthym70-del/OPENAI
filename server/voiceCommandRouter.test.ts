import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { createCompanionRuntime } from "./companionRouter.ts";
import {
  normalizeVoiceTranscript,
  parseDesktopVoiceCommand,
  parseVoiceControlCommand,
} from "./voiceCommandRouter.ts";

process.env.ULTRON_DISABLE_PERSISTED_PAIRING = "1";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not allocate free port")));
      }
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(url: string, token: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/v1/health`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for local agent at ${url}`);
}

test("parseDesktopVoiceCommand parses all 10 desktop action families accurately", () => {
  // 1. Brightness (relative, absolute, read, Tanglish)
  const inc = parseDesktopVoiceCommand("Increase brightness by 10%");
  assert.ok(inc);
  assert.equal(inc.tool, "set_brightness_relative");
  assert.deepEqual(inc.args, { direction: "increase", amount: 10 });
  assert.equal(inc.validationError, undefined);

  const dec = parseDesktopVoiceCommand("decrease screen brightness by 15 percent");
  assert.ok(dec);
  assert.equal(dec.tool, "set_brightness_relative");
  assert.deepEqual(dec.args, { direction: "decrease", amount: 15 });

  const tanglish = parseDesktopVoiceCommand("brightness 20% increase pannu");
  assert.ok(tanglish);
  assert.equal(tanglish.tool, "set_brightness_relative");
  assert.deepEqual(tanglish.args, { direction: "increase", amount: 20 });

  const abs = parseDesktopVoiceCommand("Set brightness to 80%");
  assert.ok(abs);
  assert.equal(abs.tool, "set_brightness");
  assert.deepEqual(abs.args, { level: 80 });

  const readBr = parseDesktopVoiceCommand("What is my current brightness?");
  assert.ok(readBr);
  assert.equal(readBr.tool, "get_brightness");

  // Invalid brightness amount returns validationError rather than silently clamping
  const invalidBr = parseDesktopVoiceCommand("Increase brightness by 250%");
  assert.ok(invalidBr);
  assert.equal(invalidBr.tool, "set_brightness_relative");
  assert.ok(invalidBr.validationError);

  // 2. Lock screen (high-risk confirmation required)
  const lock = parseDesktopVoiceCommand("Lock screen");
  assert.ok(lock);
  assert.equal(lock.tool, "lock_screen");
  assert.equal(lock.requiresConfirmation, true);

  // 3. Clipboard copy / paste / read
  const copy = parseDesktopVoiceCommand('Copy "hello ultron" to clipboard');
  assert.ok(copy);
  assert.equal(copy.tool, "write_clipboard");
  assert.equal(copy.args.text, "hello ultron");

  const paste = parseDesktopVoiceCommand("Paste");
  assert.ok(paste);
  assert.equal(paste.tool, "press_key");
  assert.deepEqual(paste.args.keys, ["Ctrl", "v"]);

  const readClip = parseDesktopVoiceCommand("Read clipboard");
  assert.ok(readClip);
  assert.equal(readClip.tool, "read_clipboard");

  // 4. Documents
  const openDoc = parseDesktopVoiceCommand("Open document Documents/notes.txt");
  assert.ok(openDoc);
  assert.equal(openDoc.tool, "open_document");
  assert.equal(openDoc.args.path, "Documents/notes.txt");

  const findDoc = parseDesktopVoiceCommand("Find recent documents quarterly");
  assert.ok(findDoc);
  assert.equal(findDoc.tool, "find_recent_documents");
  assert.equal(findDoc.args.query, "quarterly");

  // 5. Open application
  const openApp = parseDesktopVoiceCommand("Open Firefox");
  assert.ok(openApp);
  assert.equal(openApp.tool, "open_application");
  assert.equal(openApp.args.app, "firefox");

  // 6 & 7. Media & volume control
  const pause = parseDesktopVoiceCommand("Pause music");
  assert.ok(pause);
  assert.equal(pause.tool, "control_media");
  assert.equal(pause.args.action, "pause");

  const volUp = parseDesktopVoiceCommand("Increase volume by 10%");
  assert.ok(volUp);
  assert.equal(volUp.tool, "control_media");
  assert.deepEqual(volUp.args, { action: "volume_up", amount: 10 });

  const mute = parseDesktopVoiceCommand("Mute audio");
  assert.ok(mute);
  assert.equal(mute.tool, "control_media");
  assert.equal(mute.args.action, "mute");

  // 8. Keyboard shortcuts
  const shortcut = parseDesktopVoiceCommand("Press Ctrl+S");
  assert.ok(shortcut);
  assert.equal(shortcut.tool, "press_key");
  assert.deepEqual(shortcut.args.keys, ["Ctrl", "s"]);

  // 9. Mouse clicks
  const click = parseDesktopVoiceCommand("Click Save button");
  assert.ok(click);
  assert.equal(click.tool, "click_element");
  assert.equal(click.args.target, "Save button");

  const dblClick = parseDesktopVoiceCommand("Double click README.md");
  assert.ok(dblClick);
  assert.equal(dblClick.tool, "double_click_element");

  const rClick = parseDesktopVoiceCommand("Right click Desktop");
  assert.ok(rClick);
  assert.equal(rClick.tool, "right_click_element");

  // 10. Scrolling
  const scroll = parseDesktopVoiceCommand("Scroll down 5");
  assert.ok(scroll);
  assert.equal(scroll.tool, "scroll_screen");
  assert.deepEqual(scroll.args, { direction: "down", amount: 5 });

  // Non-command conversation returns null
  assert.equal(parseDesktopVoiceCommand("Explain quantum entanglement simply"), null);
});

test("Voice-to-tool execution fails honestly when local agent is disconnected and queues approval for lock_screen", async () => {
  let gen = 1;
  const runtime = createCompanionRuntime({
    getInterruptGeneration: () => gen,
    bumpInterruptGeneration: () => ++gen,
    recordUltronAction: () => {},
  });

  // Disconnected brightness command must NEVER claim success
  const disconnected = await runtime.executeVoiceDesktopCommand("Increase brightness by 10%");
  assert.equal(disconnected.matched, true);
  assert.equal(disconnected.ok, false);
  assert.equal(disconnected.executed, false);
  assert.equal(disconnected.verified, false);
  assert.equal(disconnected.finalStage, "local_agent_disconnected");
  assert.ok(disconnected.stages.some((s) => s.stage === "command_received"));
  assert.ok(disconnected.stages.some((s) => s.stage === "command_understood"));
  assert.ok(disconnected.stages.some((s) => s.stage === "local_agent_disconnected"));
  assert.ok(!disconnected.stages.some((s) => s.stage === "completed"));

  // High-risk command queues parameter-bound confirmation
  const lockReport = await runtime.executeVoiceDesktopCommand("Lock screen");
  assert.equal(lockReport.matched, true);
  assert.equal(lockReport.executed, false);
  assert.equal(lockReport.verified, false);
  assert.equal(lockReport.finalStage, "permission_required");
  assert.ok(lockReport.approvalId);

  // Invalid brightness amount fails cleanly at validation
  const invalid = await runtime.executeVoiceDesktopCommand("Increase brightness by 250%");
  assert.equal(invalid.matched, true);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.executed, false);
  assert.equal(invalid.verified, false);
  assert.equal(invalid.finalStage, "failed");
});

test("End-to-end voice command executes real sysfs brightness increase through paired local Linux agent", async () => {
  const tmpSysfs = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-sysfs-e2e-"));
  const blDev = path.join(tmpSysfs, "intel_backlight");
  fs.mkdirSync(blDev, { recursive: true });
  fs.writeFileSync(path.join(blDev, "brightness"), "500\n", "utf-8");
  fs.writeFileSync(path.join(blDev, "max_brightness"), "1000\n", "utf-8");

  const agentPort = await getFreePort();
  const agentToken = "ultron-e2e-integration-token-998877";
  const agentUrl = `http://127.0.0.1:${agentPort}`;

  const agentProc = spawn("python3", ["local_agent/ultron_linux_agent.py"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ULTRON_AGENT_HOST: "127.0.0.1",
      ULTRON_AGENT_PORT: String(agentPort),
      ULTRON_AGENT_TOKEN: agentToken,
      ULTRON_BACKLIGHT_DIR: tmpSysfs,
      ULTRON_EPHEMERAL_TOKEN: "1",
    },
    stdio: "pipe",
  });

  let expressServer: http.Server | null = null;

  try {
    await waitForHealth(agentUrl, agentToken);

    let gen = 1;
    const runtime = createCompanionRuntime({
      getInterruptGeneration: () => gen,
      bumpInterruptGeneration: () => ++gen,
      recordUltronAction: () => {},
    });

    const app = express();
    app.use(express.json());
    app.use("/v1/companion", runtime.router);

    const apiPort = await getFreePort();
    expressServer = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(apiPort, "127.0.0.1", () => resolve(srv));
    });
    const apiBase = `http://127.0.0.1:${apiPort}/v1/companion`;

    // 1. Pair backend to the real loopback Python Linux agent
    const connectRes = await fetch(`${apiBase}/agent/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: agentUrl, token: agentToken }),
    });
    const connectJson = (await connectRes.json()) as { ok: boolean; connected: boolean };
    assert.equal(connectRes.status, 200);
    assert.equal(connectJson.ok, true);
    assert.equal(connectJson.connected, true);

    // 2. Execute natural-language voice command "Increase brightness by 10%"
    const cmdRes = await fetch(`${apiBase}/voice-command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "Increase brightness by 10%" }),
    });
    const cmdJson = (await cmdRes.json()) as {
      matched: boolean;
      ok: boolean;
      executed: boolean;
      verified: boolean;
      finalStage: string;
      stages: Array<{ stage: string; label: string }>;
      reply: string;
      result?: { before_percent?: number; after_percent?: number; delta_percent?: number };
    };

    assert.equal(cmdRes.status, 200);
    assert.equal(cmdJson.matched, true);
    assert.equal(cmdJson.ok, true);
    assert.equal(cmdJson.executed, true);
    assert.equal(cmdJson.verified, true);
    assert.equal(cmdJson.finalStage, "completed");
    assert.deepEqual(
      cmdJson.stages.map((s) => s.stage),
      [
        "command_received",
        "command_understood",
        "connecting_to_desktop",
        "executing_action",
        "verifying_result",
        "completed",
      ],
    );
    assert.equal(cmdJson.result?.before_percent, 50);
    assert.equal(cmdJson.result?.after_percent, 60);
    assert.match(cmdJson.reply, /50% to 60%/);

    // 3. Verify the real Linux sysfs brightness file actually updated on disk!
    const rawDiskValue = fs.readFileSync(path.join(blDev, "brightness"), "utf-8").trim();
    assert.equal(rawDiskValue, "600");

    // 4. Verify Stop cancellation notifies the paired agent and increments generation
    const stopRes = await fetch(`${apiBase}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "E2E cancel check" }),
    });
    const stopJson = (await stopRes.json()) as { ok: boolean; agentNotified: boolean; generation: number };
    assert.equal(stopJson.ok, true);
    assert.equal(stopJson.agentNotified, true);
    assert.equal(stopJson.generation, 2);
  } finally {
    if (expressServer) {
      await new Promise<void>((resolve) => expressServer!.close(() => resolve()));
    }
    agentProc.kill("SIGTERM");
    fs.rmSync(tmpSysfs, { recursive: true, force: true });
  }
});

test("parseDesktopVoiceCommand parses mouse move, click here, typing, Enter, scroll, and compound browser search", () => {
  const moveCenter = parseDesktopVoiceCommand("Move the mouse to the center.");
  assert.ok(moveCenter);
  assert.equal(moveCenter.tool, "move_mouse");
  assert.deepEqual(moveCenter.args, { position: "center", label: "screen center" });
  assert.equal(moveCenter.validationError, undefined);

  const moveXY = parseDesktopVoiceCommand("Move mouse to 640, 480");
  assert.ok(moveXY);
  assert.equal(moveXY.tool, "move_mouse");
  assert.deepEqual(moveXY.args, { x: 640, y: 480 });

  const clickHere = parseDesktopVoiceCommand("Click here.");
  assert.ok(clickHere);
  assert.equal(clickHere.tool, "click_element");
  assert.equal(clickHere.args.atCurrentPointer, true);

  const dblIcon = parseDesktopVoiceCommand("Double-click this icon.");
  assert.ok(dblIcon);
  assert.equal(dblIcon.tool, "double_click_element");
  assert.equal(dblIcon.args.target, "this icon");

  const rightHere = parseDesktopVoiceCommand("Right-click here.");
  assert.ok(rightHere);
  assert.equal(rightHere.tool, "right_click_element");
  assert.equal(rightHere.args.atCurrentPointer, true);

  const typeHello = parseDesktopVoiceCommand("Type Hello World.");
  assert.ok(typeHello);
  assert.equal(typeHello.tool, "type_text");
  assert.equal(typeHello.args.text, "Hello World");

  const typeTest = parseDesktopVoiceCommand("Type ULTRON REAL DESKTOP TEST.");
  assert.ok(typeTest);
  assert.equal(typeTest.tool, "type_text");
  assert.equal(typeTest.args.text, "ULTRON REAL DESKTOP TEST");

  const pressEnter = parseDesktopVoiceCommand("Press Enter.");
  assert.ok(pressEnter);
  assert.equal(pressEnter.tool, "press_key");
  assert.deepEqual(pressEnter.args.keys, ["Return"]);

  const scrollDown = parseDesktopVoiceCommand("Scroll down.");
  assert.ok(scrollDown);
  assert.equal(scrollDown.tool, "scroll_screen");
  assert.deepEqual(scrollDown.args, { direction: "down", amount: 3 });

  const browserSearch = parseDesktopVoiceCommand("Open the browser and search for Python.");
  assert.ok(browserSearch);
  assert.equal(browserSearch.tool, "open_application");
  assert.equal(browserSearch.validationError, undefined);
  assert.ok(Array.isArray(browserSearch.steps));
  assert.equal(browserSearch.steps.length, 4);
  assert.equal(browserSearch.steps[0].tool, "open_application");
  assert.equal(browserSearch.steps[0].args.app, "firefox");
  assert.equal(browserSearch.steps[1].tool, "press_key");
  assert.deepEqual(browserSearch.steps[1].args.keys, ["Ctrl", "l"]);
  assert.equal(browserSearch.steps[2].tool, "type_text");
  assert.equal(browserSearch.steps[2].args.text, "Python");
  assert.equal(browserSearch.steps[3].tool, "press_key");
  assert.deepEqual(browserSearch.steps[3].args.keys, ["Return"]);
});

test("End-to-end voice commands execute real Wayland ydotool dispatch through paired local Linux agent", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ultron-ydotool-e2e-"));
  const logFile = path.join(tmpDir, "ydotool.jsonl");
  const fakeSock = path.join(tmpDir, ".ydotool_socket");
  fs.writeFileSync(fakeSock, "", "utf-8");

  const fakeYd = path.join(tmpDir, "ydotool");
  fs.writeFileSync(
    fakeYd,
    [
      "#!/usr/bin/env python3",
      "import json, os, sys",
      "with open(os.environ['FAKE_YD_LOG'], 'a', encoding='utf-8') as f:",
      "    f.write(json.dumps({'argv': sys.argv[1:], 'socket': os.environ.get('YDOTOOL_SOCKET', '')}) + '\\n')",
      "sys.exit(0)",
    ].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );

  for (const stubName of ["gnome-screenshot", "grim", "spectacle", "tesseract"]) {
    fs.writeFileSync(
      path.join(tmpDir, stubName),
      "#!/usr/bin/env sh\nexit 1\n",
      { encoding: "utf-8", mode: 0o755 },
    );
  }

  const agentPort = await getFreePort();
  const agentToken = "ultron-ydotool-e2e-token-123456";
  const agentUrl = `http://127.0.0.1:${agentPort}`;

  const cleanEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${tmpDir}:${process.env.PATH || ""}`,
    XDG_SESSION_TYPE: "wayland",
    ULTRON_AGENT_HOST: "127.0.0.1",
    ULTRON_AGENT_PORT: String(agentPort),
    ULTRON_AGENT_TOKEN: agentToken,
    ULTRON_YDOTOOL_SOCKET: fakeSock,
    ULTRON_EPHEMERAL_TOKEN: "1",
    FAKE_YD_LOG: logFile,
  };
  delete cleanEnv.DISPLAY;
  delete cleanEnv.WAYLAND_DISPLAY;
  delete cleanEnv.DBUS_SESSION_BUS_ADDRESS;
  delete cleanEnv.AT_SPI_BUS_ADDRESS;

  const agentProc = spawn("python3", ["local_agent/ultron_linux_agent.py"], {
    cwd: process.cwd(),
    env: cleanEnv,
    stdio: "pipe",
  });

  try {
    await waitForHealth(agentUrl, agentToken);

    let gen = 1;
    const runtime = createCompanionRuntime({
      getInterruptGeneration: () => gen,
      bumpInterruptGeneration: () => ++gen,
      recordUltronAction: () => {},
    });

    const app = express();
    app.use(express.json());
    app.use("/v1/companion", runtime.router);
    const apiPort = await getFreePort();
    const expressServer = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(apiPort, "127.0.0.1", () => resolve(srv));
    });

    try {
      const apiBase = `http://127.0.0.1:${apiPort}/v1/companion`;
      const connectRes = await fetch(`${apiBase}/agent/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: agentUrl, token: agentToken }),
      });
      assert.equal(connectRes.status, 200);

      for (const phrase of [
        "Move the mouse to the center.",
        "Type ULTRON REAL DESKTOP TEST.",
        "Press Enter.",
        "Scroll down.",
        "Click here.",
      ]) {
        const r = await runtime.executeVoiceDesktopCommand(phrase);
        assert.equal(r.matched, true, phrase);
        assert.equal(r.ok, true, `${phrase}: ${r.reply}`);
        assert.equal(r.executed, true, phrase);
        assert.equal(r.verified, true, phrase);
        assert.equal(r.finalStage, "completed", phrase);
      }

      // Ambiguous named target without AT-SPI/OCR coordinates must NOT click
      const ambig = await runtime.executeVoiceDesktopCommand("Double-click this icon.");
      assert.equal(ambig.matched, true);
      assert.equal(ambig.executed, false);
      assert.equal(ambig.verified, false);
      assert.equal(ambig.finalStage, "permission_required");

      const entries = fs
        .readFileSync(logFile, "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { argv: string[]; socket: string });
      const argvs = entries.map((e) => e.argv);

      assert.ok(argvs.some((a) => a[0] === "mousemove" && a[1] === "--absolute"));
      assert.ok(argvs.some((a) => a.join(" ") === "type --key-delay 12 -- ULTRON REAL DESKTOP TEST"));
      assert.ok(argvs.some((a) => a.join(" ") === "key 28:1 28:0"));
      assert.ok(argvs.some((a) => a.join(" ") === "mousemove --wheel -x 0 -y -3"));
      assert.ok(argvs.some((a) => a.join(" ") === "click 0xC0"));
      // Ensure double-click never fired when target wasn't resolved
      assert.ok(!argvs.some((a) => a.includes("--repeat")));
      for (const e of entries) {
        assert.equal(e.socket, fakeSock);
      }
    } finally {
      await new Promise<void>((resolve) => expressServer.close(() => resolve()));
    }
  } finally {
    agentProc.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Named click rejects stale coordinates when screen hash changes between capture and click", async () => {
  const token = "stale-frame-test-token-456789";
  let captureCount = 0;
  let clickDispatched = false;

  const mockAgent = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }
    if (req.url === "/v1/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, desktop_session: "wayland", platform: "linux", capabilities: {} }));
      return;
    }
    if (req.url === "/v1/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tools_installed: {} }));
      return;
    }
    if (req.url === "/v1/execute" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { tool: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        if (parsed.tool === "capture_screen") {
          captureCount += 1;
          res.end(
            JSON.stringify({
              ok: true,
              verified: true,
              frame_sha256: captureCount === 1 ? "aaa111" : "bbb222",
            }),
          );
          return;
        }
        if (parsed.tool === "inspect_accessibility_tree") {
          res.end(
            JSON.stringify({
              ok: true,
              verified: true,
              controls: [
                {
                  app: "firefox",
                  role: "push button",
                  name: "Refresh",
                  x: 240,
                  y: 120,
                  w: 32,
                  h: 32,
                },
              ],
            }),
          );
          return;
        }
        if (parsed.tool === "click_element") {
          clickDispatched = true;
          res.end(JSON.stringify({ ok: true, verified: true, message: "clicked" }));
          return;
        }
        res.end(JSON.stringify({ ok: true, verified: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await getFreePort();
  await new Promise<void>((resolve) => mockAgent.listen(port, "127.0.0.1", () => resolve()));

  try {
    let gen = 1;
    const runtime = createCompanionRuntime({
      getInterruptGeneration: () => gen,
      bumpInterruptGeneration: () => ++gen,
      recordUltronAction: () => {},
    });
    const app = express();
    app.use(express.json());
    app.use("/v1/companion", runtime.router);
    const apiPort = await getFreePort();
    const apiSrv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(apiPort, "127.0.0.1", () => resolve(s));
    });

    try {
      const connectRes = await fetch(`http://127.0.0.1:${apiPort}/v1/companion/agent/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: `http://127.0.0.1:${port}`, token }),
      });
      assert.equal(connectRes.status, 200);

      const report = await runtime.executeVoiceDesktopCommand("Click Refresh");
      assert.equal(report.matched, true);
      assert.equal(report.ok, false);
      assert.equal(report.executed, false);
      assert.equal(report.verified, false);
      assert.equal(report.finalStage, "failed");
      assert.equal(clickDispatched, false);
      assert.match(report.reply, /changed|stale/i);
    } finally {
      await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => mockAgent.close(() => resolve()));
  }
});

test("parseDesktopVoiceCommand handles Tamil, Tanglish, and relative mouse movement", () => {
  const taOpen = parseDesktopVoiceCommand("பயர்பாக்ஸ் திற");
  assert.ok(taOpen);
  assert.equal(taOpen.tool, "open_application");
  assert.equal(taOpen.args.app, "firefox");

  const taMove = parseDesktopVoiceCommand("மவுஸை நடுவில் நகர்த்து");
  assert.ok(taMove);
  assert.equal(taMove.tool, "move_mouse");
  assert.equal(taMove.args.position, "center");

  const taClick = parseDesktopVoiceCommand("இங்கே கிளிக் செய்");
  assert.ok(taClick);
  assert.equal(taClick.tool, "click_element");
  assert.equal(taClick.args.atCurrentPointer, true);

  const tlOpen = parseDesktopVoiceCommand("Firefox open pannu");
  assert.ok(tlOpen);
  assert.equal(tlOpen.tool, "open_application");
  assert.equal(tlOpen.args.app, "firefox");

  const tlMove = parseDesktopVoiceCommand("Mouse ah center ku move pannu");
  assert.ok(tlMove);
  assert.equal(tlMove.tool, "move_mouse");
  assert.equal(tlMove.args.position, "center");

  const tlClick = parseDesktopVoiceCommand("Inga click pannu");
  assert.ok(tlClick);
  assert.equal(tlClick.tool, "click_element");
  assert.equal(tlClick.args.atCurrentPointer, true);

  const relRight = parseDesktopVoiceCommand("Move mouse right 50");
  assert.ok(relRight);
  assert.equal(relRight.tool, "move_mouse");
  assert.deepEqual(relRight.args, { relative: true, dx: 50, dy: 0, label: "right 50px" });

  const relUp = parseDesktopVoiceCommand("Move cursor up 120 px");
  assert.ok(relUp);
  assert.equal(relUp.tool, "move_mouse");
  assert.deepEqual(relUp.args, { relative: true, dx: 0, dy: -120, label: "up 120px" });

  // Screen questions must return null from desktop parser so intentRouter handles them
  assert.equal(parseDesktopVoiceCommand("What is on my screen?"), null);
  assert.equal(parseDesktopVoiceCommand("Screen la enna irukku?"), null);
  assert.equal(parseDesktopVoiceCommand("ஸ்கிரீன்ல என்ன இருக்கு?"), null);
});

test("Release 11: list_windows and focus_window parse EN, Tamil, and Tanglish intents with riskTier auto", () => {
  // List windows (EN / Tanglish / Tamil)
  for (const phrase of [
    "List open windows",
    "Show open windows",
    "What windows are open?",
    "Open windows kaatu",
    "Enna windows open irukku?",
    "திறந்த விண்டோக்கள் காட்டு",
  ]) {
    const parsed = parseDesktopVoiceCommand(phrase);
    assert.ok(parsed, `Expected list_windows match for: ${phrase}`);
    assert.equal(parsed.tool, "list_windows");
    assert.equal(parsed.riskTier, "auto");
    assert.equal(parsed.requiresConfirmation, false);
  }

  // Bare "switch window" preserves Alt+Tab fallback
  const bareSwitch = parseDesktopVoiceCommand("Switch window");
  assert.ok(bareSwitch);
  assert.equal(bareSwitch.tool, "press_key");
  assert.deepEqual(bareSwitch.args.keys, ["Alt", "Tab"]);

  // Focus window (EN / Tanglish / Tamil)
  const enFocus = parseDesktopVoiceCommand("focus VS Code");
  assert.ok(enFocus);
  assert.equal(enFocus.tool, "focus_window");
  assert.equal(enFocus.args.title, "VS Code");
  assert.equal(enFocus.riskTier, "auto");
  assert.equal(enFocus.requiresConfirmation, false);

  const enSwitch = parseDesktopVoiceCommand("switch to Chrome");
  assert.ok(enSwitch);
  assert.equal(enSwitch.tool, "focus_window");
  assert.equal(enSwitch.args.title, "Chrome");
  assert.equal(enSwitch.riskTier, "auto");
  assert.equal(enSwitch.requiresConfirmation, false);

  const tlFocus = parseDesktopVoiceCommand("Chrome-ku maathu");
  assert.ok(tlFocus);
  assert.equal(tlFocus.tool, "focus_window");
  assert.equal(tlFocus.args.title, "Chrome");
  assert.equal(tlFocus.riskTier, "auto");
  assert.equal(tlFocus.requiresConfirmation, false);

  const tlFocus2 = parseDesktopVoiceCommand("Firefox window focus pannu");
  assert.ok(tlFocus2);
  assert.equal(tlFocus2.tool, "focus_window");
  assert.equal(tlFocus2.args.title, "Firefox");
  assert.equal(tlFocus2.riskTier, "auto");

  const taFocus = parseDesktopVoiceCommand("குரோம் விண்டோவுக்கு மாற்று");
  assert.ok(taFocus);
  assert.equal(taFocus.tool, "focus_window");
  assert.equal(taFocus.args.title, "குரோம்");
  assert.equal(taFocus.riskTier, "auto");
  assert.equal(taFocus.requiresConfirmation, false);
});

test("Universal website opener, site search, bare YouTube autoplay, and desktop app aliases", () => {
  // Websites by name
  const gh = parseDesktopVoiceCommand("open github");
  assert.equal(gh?.tool, "open_url");
  assert.equal(gh?.args.url, "https://github.com/");

  const gmail = parseDesktopVoiceCommand("open gmail");
  assert.equal(gmail?.tool, "open_url");
  assert.equal(gmail?.args.url, "https://mail.google.com/");

  const wa = parseDesktopVoiceCommand("open whatsapp");
  assert.equal(wa?.tool, "open_url");
  assert.equal(wa?.args.url, "https://web.whatsapp.com/");

  const gpt = parseDesktopVoiceCommand("open chatgpt");
  assert.equal(gpt?.tool, "open_url");
  assert.equal(gpt?.args.url, "https://chatgpt.com/");

  const spotifyWeb = parseDesktopVoiceCommand("open spotify web");
  assert.equal(spotifyWeb?.tool, "open_url");
  assert.equal(spotifyWeb?.args.url, "https://open.spotify.com/");

  // Bare domain & explicit URL
  const domain = parseDesktopVoiceCommand("open github.com");
  assert.equal(domain?.tool, "open_url");
  assert.equal(domain?.args.url, "https://github.com/");

  const goUrl = parseDesktopVoiceCommand("go to https://news.ycombinator.com");
  assert.equal(goUrl?.tool, "open_url");
  assert.equal(goUrl?.args.url, "https://news.ycombinator.com/");

  // Reject unsafe schemes
  assert.equal(parseDesktopVoiceCommand("go to javascript:alert(1)"), null);
  assert.equal(parseDesktopVoiceCommand("open file:///etc/passwd"), null);

  // Multi-engine search
  const sGoogle = parseDesktopVoiceCommand("search react hooks on google");
  assert.equal(sGoogle?.tool, "open_url");
  assert.equal(sGoogle?.args.url, "https://www.google.com/search?q=react%20hooks");

  const sGh = parseDesktopVoiceCommand("search rust async on github");
  assert.equal(sGh?.tool, "open_url");
  assert.equal(sGh?.args.url, "https://github.com/search?q=rust%20async");

  const sAmz = parseDesktopVoiceCommand("search headphones on amazon");
  assert.equal(sAmz?.tool, "open_url");
  assert.equal(sAmz?.args.url, "https://www.amazon.in/s?k=headphones");

  const sWiki = parseDesktopVoiceCommand("search linux on wikipedia");
  assert.equal(sWiki?.tool, "open_url");
  assert.equal(sWiki?.args.url, "https://en.wikipedia.org/wiki/Special:Search?search=linux");

  // Bare YouTube autoplay
  const ytAuto = parseDesktopVoiceCommand("play tamil song aeroplane from scene");
  assert.equal(ytAuto?.tool, "open_url");
  assert.equal(ytAuto?.args.service, "youtube");
  assert.equal(ytAuto?.args.autoplay, true);
  assert.equal(ytAuto?.args.query, "tamil song aeroplane from scene");

  // Desktop apps
  for (const [phrase, expectedApp] of [
    ["open vs code", "code"],
    ["launch code", "code"],
    ["open calculator", "gnome-calculator"],
    ["open files", "nautilus"],
    ["open nautilus", "nautilus"],
    ["open settings", "gnome-control-center"],
    ["open chrome", "google-chrome"],
    ["open spotify", "spotify"],
    ["open discord", "discord"],
    ["open libreoffice", "libreoffice"],
    ["open antigravity", "antigravity"],
    ["open text editor", "gnome-text-editor"],
  ] as const) {
    const parsed = parseDesktopVoiceCommand(phrase);
    assert.equal(parsed?.tool, "open_application", `Expected open_application for "${phrase}"`);
    assert.equal(parsed?.args.app, expectedApp, phrase);
  }
});

test("normalizeVoiceTranscript collapses duplicates, strips fillers, and fixes phonetic mishearings", () => {
  assert.equal(normalizeVoiceTranscript("refresh page refresh page"), "refresh page");
  assert.equal(normalizeVoiceTranscript("play song play song"), "play song");
  assert.equal(normalizeVoiceTranscript("um open u tube konjam please"), "open youtube");
  assert.equal(normalizeVoiceTranscript("re fresh the page machan"), "refresh the page");
  assert.equal(normalizeVoiceTranscript("increase bright ness please"), "increase brightness");
  assert.equal(normalizeVoiceTranscript("new tap"), "new tab");
  assert.equal(normalizeVoiceTranscript("close tap"), "close tab");
  assert.equal(normalizeVoiceTranscript("alt tap"), "alt tab");
  assert.equal(normalizeVoiceTranscript("open v s code"), "open vscode");
  assert.equal(normalizeVoiceTranscript("open git hub"), "open github");
  assert.equal(normalizeVoiceTranscript("play any song no mor qns"), "play any song");
  assert.equal(normalizeVoiceTranscript("play any song without asking"), "play any song");
});

test("parseVoiceControlCommand handles freeze, stop everything, and ultron stop", () => {
  assert.deepEqual(parseVoiceControlCommand("freeze"), { kind: "stop_all" });
  assert.deepEqual(parseVoiceControlCommand("stop everything"), { kind: "stop_all" });
  assert.deepEqual(parseVoiceControlCommand("ultron stop"), { kind: "stop_task" });
});

test("Zero-question autoplay fast-path and download_file Level-2 confirmation gating", () => {
  const anySong = parseDesktopVoiceCommand("play any song");
  assert.equal(anySong?.tool, "open_url");
  assert.equal(anySong?.args.autoplay, true);

  const noQ = parseDesktopVoiceCommand("play any song no more questions");
  assert.equal(noQ?.tool, "open_url");
  assert.equal(noQ?.args.autoplay, true);

  const tamil = parseDesktopVoiceCommand("play a random tamil song please");
  assert.equal(tamil?.tool, "open_url");
  assert.equal(tamil?.args.query, "tamil hit songs");
  assert.equal(tamil?.args.autoplay, true);

  const chill = parseDesktopVoiceCommand("play some chill music");
  assert.equal(chill?.tool, "open_url");
  assert.equal(chill?.args.query, "chill hit songs");
  assert.equal(chill?.args.autoplay, true);

  const pause = parseDesktopVoiceCommand("pause music");
  assert.equal(pause?.tool, "control_media");
  assert.equal(pause?.args.action, "pause");

  const dl = parseDesktopVoiceCommand("download https://example.com/app.deb as app.deb");
  assert.equal(dl?.tool, "download_file");
  assert.equal(dl?.requiresConfirmation, true);
  assert.equal(dl?.args.filename, "app.deb");
});


