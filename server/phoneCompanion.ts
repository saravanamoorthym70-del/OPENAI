import os from "node:os";
import express, { type Request, type RequestHandler, type Response, type Router } from "express";

export interface CompanionPendingApproval {
  id: string;
  taskId?: string;
  toolId?: string;
  reason?: string;
  status: string;
  createdAt?: string | number;
}

export interface CompanionWorkersResult {
  ok: boolean;
  running?: string[];
  queue_count?: number;
  events?: Array<Record<string, unknown>>;
  count?: number;
  error?: string;
}

export interface CompanionApprovalDecisionResult {
  ok: boolean;
  status: number;
  error?: string;
  approved?: boolean;
  denied?: boolean;
}

export interface PhoneCompanionDeps {
  authMiddleware: RequestHandler;
  getUserId: (req: Request) => string;
  getWorkersStatus?: () => Promise<CompanionWorkersResult>;
  getWorkersEvents?: () => Promise<CompanionWorkersResult>;
  listPendingApprovals?: (userId: string) => CompanionPendingApproval[];
  decideApproval?: (
    userId: string,
    approvalId: string,
    decision: "approve" | "reject",
  ) => CompanionApprovalDecisionResult;
  runRoutine?: (userId: string, routineName: string) => Promise<{ ok: boolean; status?: number; detail?: string; error?: string }>;
  stopAll?: (userId: string) => Promise<{ ok: boolean; detail?: string }>;
}

/**
 * Resolve the laptop's primary non-internal IPv4 address for LAN/Tailscale access.
 * Never returns tokens or secrets.
 */
export function getLanCompanionUrl(port: number = 3000): string | null {
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (name.startsWith("tailscale") || addr.address.startsWith("100.")) {
        return `http://${addr.address}:${port}/companion`;
      }
      candidates.push(addr.address);
    }
  }
  return candidates.length > 0 ? `http://${candidates[0]}:${port}/companion` : null;
}

function buildAllowedOrigins(req: Request): Set<string> {
  const allowed = new Set<string>();
  const host = String(req.headers.host || "").trim();
  if (host) {
    allowed.add(`http://${host}`);
    allowed.add(`https://${host}`);
  }
  return allowed;
}

function buildCompanionHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <title>OpenUltron Companion</title>
  <style>
    :root { color-scheme: dark; --bg: #0b0f17; --card: #131a26; --border: #243044; --text: #e5ecf6; --muted: #8ea0ba; --accent: #38bdf8; --danger: #ef4444; --ok: #22c55e; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 14px; max-width: 520px; margin-inline: auto; }
    h1 { font-size: 1.15rem; margin: 0 0 10px; display: flex; justify-content: space-between; align-items: center; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 12px; margin-bottom: 12px; }
    .row { display: flex; gap: 8px; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    input, button { font-size: 0.95rem; border-radius: 10px; border: 1px solid var(--border); padding: 10px 12px; }
    input { flex: 1; background: #0d1420; color: var(--text); min-width: 0; }
    button { background: #1d293d; color: var(--text); font-weight: 600; cursor: pointer; }
    button:active { transform: scale(0.98); }
    button.primary { background: var(--accent); color: #05111a; border-color: transparent; }
    button.danger { background: var(--danger); color: #fff; border-color: transparent; grid-column: span 2; }
    button.ok { background: var(--ok); color: #06210f; border-color: transparent; }
    .muted { color: var(--muted); font-size: 0.82rem; }
    .status { font-size: 0.88rem; margin-top: 8px; min-height: 1.2em; word-break: break-word; }
    ul { list-style: none; padding: 0; margin: 6px 0 0; }
    li { border-top: 1px solid var(--border); padding: 8px 0; font-size: 0.86rem; }
    li:first-child { border-top: 0; }
    .approval-actions { display: flex; gap: 8px; margin-top: 6px; }
  </style>
</head>
<body>
  <h1>
    <span>OpenUltron Remote</span>
    <span id="connBadge" class="muted">Locked</span>
  </h1>

  <section class="card">
    <div class="muted" style="margin-bottom:6px">Session Token / Passcode (stored in sessionStorage only)</div>
    <div class="row">
      <input id="tokenInput" type="password" autocomplete="off" placeholder="Enter auth token" />
      <button id="saveTokenBtn" class="primary" type="button">Connect</button>
    </div>
  </section>

  <section class="card">
    <div class="row">
      <input id="cmdInput" type="text" placeholder="Say or type a command..." />
      <button id="micBtn" type="button" title="Voice input">Mic</button>
      <button id="sendBtn" class="primary" type="button">Send</button>
    </div>
    <div id="cmdStatus" class="status muted">Ready.</div>
  </section>

  <section class="card">
    <div class="grid">
      <button data-cmd="refresh this page" type="button">Refresh Page</button>
      <button data-cmd="play any tamil song on youtube in chrome no more qns" type="button">Play Any Song</button>
      <button data-cmd="play pause" type="button">Pause / Resume</button>
      <button data-cmd="increase brightness" type="button">Brightness +10%</button>
      <button data-cmd="decrease brightness" type="button">Brightness -10%</button>
      <button id="codingBtn" type="button">Coding Mode</button>
      <button id="stopBtn" class="danger" type="button">Stop All</button>
    </div>
  </section>

  <section class="card">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <strong>Background Workers</strong>
      <span id="workerMeta" class="muted">--</span>
    </div>
    <ul id="eventList"></ul>
  </section>

  <section class="card">
    <strong>Pending Approvals</strong>
    <ul id="approvalList"></ul>
  </section>

  <script>
    (function () {
      const TOKEN_KEY = "ultron_companion_token";
      const tokenInput = document.getElementById("tokenInput");
      const connBadge = document.getElementById("connBadge");
      const cmdInput = document.getElementById("cmdInput");
      const cmdStatus = document.getElementById("cmdStatus");
      const workerMeta = document.getElementById("workerMeta");
      const eventList = document.getElementById("eventList");
      const approvalList = document.getElementById("approvalList");

      function getToken() { return sessionStorage.getItem(TOKEN_KEY) || ""; }
      function setStatus(text) { cmdStatus.textContent = text; }
      function authHeaders() {
        const t = getToken();
        const h = { "Content-Type": "application/json" };
        if (t) h["Authorization"] = "Bearer " + t;
        return h;
      }

      if (getToken()) {
        connBadge.textContent = "Ready";
      }

      document.getElementById("saveTokenBtn").addEventListener("click", function () {
        const v = tokenInput.value.trim();
        if (v) sessionStorage.setItem(TOKEN_KEY, v);
        else sessionStorage.removeItem(TOKEN_KEY);
        tokenInput.value = "";
        connBadge.textContent = v ? "Connected" : "No Token";
        pollState();
      });

      async function sendCommand(text) {
        const clean = String(text || "").trim();
        if (!clean) return;
        setStatus("Sending: " + clean);
        try {
          const resp = await fetch("/v1/voice/turn", {
            method: "POST",
            headers: authHeaders(),
            body: JSON.stringify({ transcript: clean, interactionMode: "voice" }),
          });
          const data = await resp.json().catch(function () { return {}; });
          if (resp.status === 401) {
            connBadge.textContent = "Unauthorized";
            setStatus("401 Unauthorized — enter valid token.");
            return;
          }
          setStatus(data.spokenReply || data.reply || data.message || ("HTTP " + resp.status));
        } catch (err) {
          setStatus("Request failed.");
        }
      }

      document.getElementById("sendBtn").addEventListener("click", function () {
        const val = cmdInput.value;
        cmdInput.value = "";
        sendCommand(val);
      });

      cmdInput.addEventListener("keydown", function (e) {
        if (e.key === "Enter") {
          const val = cmdInput.value;
          cmdInput.value = "";
          sendCommand(val);
        }
      });

      document.querySelectorAll("button[data-cmd]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          sendCommand(btn.getAttribute("data-cmd") || "");
        });
      });

      document.getElementById("codingBtn").addEventListener("click", async function () {
        setStatus("Starting Coding Mode...");
        const resp = await fetch("/companion/api/routines/coding_mode", { method: "POST", headers: authHeaders() });
        const data = await resp.json().catch(function () { return {}; });
        setStatus(resp.ok ? (data.detail || "Coding Mode started.") : ("Error HTTP " + resp.status));
      });

      document.getElementById("stopBtn").addEventListener("click", async function () {
        setStatus("Stopping all actions...");
        const resp = await fetch("/companion/api/stop-all", { method: "POST", headers: authHeaders() });
        setStatus(resp.ok ? "Stop All sent." : ("Stop failed HTTP " + resp.status));
      });

      document.getElementById("micBtn").addEventListener("click", function () {
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) { setStatus("Speech recognition unavailable in this browser."); return; }
        const rec = new SR();
        rec.lang = "en-IN";
        rec.interimResults = false;
        rec.onresult = function (evt) {
          const text = evt.results && evt.results[0] && evt.results[0][0] ? evt.results[0][0].transcript : "";
          if (text) sendCommand(text);
        };
        rec.onerror = function () { setStatus("Mic error."); };
        rec.start();
        setStatus("Listening...");
      });

      function renderEvents(events) {
        eventList.textContent = "";
        if (!Array.isArray(events) || events.length === 0) {
          const li = document.createElement("li");
          li.className = "muted";
          li.textContent = "No new background alerts.";
          eventList.appendChild(li);
          return;
        }
        events.slice(-8).reverse().forEach(function (ev) {
          const li = document.createElement("li");
          li.textContent = String(ev.summary || ev.kind || "event");
          eventList.appendChild(li);
        });
      }

      function renderApprovals(items) {
        approvalList.textContent = "";
        if (!Array.isArray(items) || items.length === 0) {
          const li = document.createElement("li");
          li.className = "muted";
          li.textContent = "No pending approvals.";
          approvalList.appendChild(li);
          return;
        }
        items.forEach(function (item) {
          const li = document.createElement("li");
          const label = document.createElement("div");
          label.textContent = String(item.toolId || "Action") + ": " + String(item.reason || "Needs approval");
          li.appendChild(label);
          const bar = document.createElement("div");
          bar.className = "approval-actions";
          const okBtn = document.createElement("button");
          okBtn.className = "ok";
          okBtn.type = "button";
          okBtn.textContent = "Approve";
          okBtn.addEventListener("click", async function () {
            await fetch("/companion/api/approvals/" + encodeURIComponent(item.id) + "/approve", { method: "POST", headers: authHeaders() });
            pollState();
          });
          const noBtn = document.createElement("button");
          noBtn.type = "button";
          noBtn.textContent = "Cancel";
          noBtn.addEventListener("click", async function () {
            await fetch("/companion/api/approvals/" + encodeURIComponent(item.id) + "/deny", { method: "POST", headers: authHeaders() });
            pollState();
          });
          bar.appendChild(okBtn);
          bar.appendChild(noBtn);
          li.appendChild(bar);
          approvalList.appendChild(li);
        });
      }

      async function pollState() {
        try {
          const [wResp, aResp] = await Promise.all([
            fetch("/companion/api/workers/status", { headers: authHeaders() }),
            fetch("/companion/api/approvals", { headers: authHeaders() }),
          ]);
          if (wResp.status === 401 || aResp.status === 401) {
            connBadge.textContent = "Auth needed";
            return;
          }
          if (wResp.ok) {
            const wData = await wResp.json();
            const running = Array.isArray(wData.running) ? wData.running.join(", ") || "idle" : "idle";
            workerMeta.textContent = running + " · q=" + String(wData.queue_count || 0);
            if ((wData.queue_count || 0) > 0) {
              const evResp = await fetch("/companion/api/workers/events", { headers: authHeaders() });
              if (evResp.ok) {
                const evData = await evResp.json();
                renderEvents(evData.events || []);
              }
            }
          }
          if (aResp.ok) {
            const aData = await aResp.json();
            renderApprovals(aData.actions || []);
          }
        } catch (_e) {
          workerMeta.textContent = "offline";
        }
      }

      renderEvents([]);
      renderApprovals([]);
      pollState();
      setInterval(pollState, 6000);
    })();
  </script>
</body>
</html>`;
}

export function createPhoneCompanionRouter(deps: PhoneCompanionDeps): Router {
  const router = express.Router();

  // Origin guard allowing same-host (LAN/Tailscale) requests while blocking foreign cross-site origins
  router.use("/api", (req: Request, res: Response, next) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (origin) {
      const allowed = buildAllowedOrigins(req);
      if (!allowed.has(origin)) {
        return res.status(403).json({ ok: false, error: "Origin not allowed." });
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    return next();
  });

  // Self-contained mobile remote HTML shell (contains zero hardcoded tokens or secrets)
  router.get("/", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(buildCompanionHtml());
  });

  // All API routes strictly protected behind existing authMiddleware
  router.use("/api", deps.authMiddleware);

  router.get("/api/workers/status", async (_req: Request, res: Response) => {
    if (!deps.getWorkersStatus) {
      return res.json({ ok: true, running: [], queue_count: 0 });
    }
    const out = await deps.getWorkersStatus();
    return res.status(out.ok ? 200 : 503).json(out);
  });

  router.get("/api/workers/events", async (_req: Request, res: Response) => {
    if (!deps.getWorkersEvents) {
      return res.json({ ok: true, events: [], count: 0 });
    }
    const out = await deps.getWorkersEvents();
    return res.status(out.ok ? 200 : 503).json(out);
  });

  router.get("/api/approvals", (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const actions = deps.listPendingApprovals ? deps.listPendingApprovals(userId) : [];
    return res.json({ ok: true, actions });
  });

  const handleDecision = (decision: "approve" | "reject", req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ ok: false, error: "Approval ID is required." });
    }
    if (!deps.decideApproval) {
      return res.status(404).json({ ok: false, error: "Approval not found." });
    }
    const result = deps.decideApproval(userId, id, decision);
    return res.status(result.status).json(result);
  };

  router.post("/api/approvals/:id/approve", (req, res) => handleDecision("approve", req, res));
  router.post("/api/approvals/:id/deny", (req, res) => handleDecision("reject", req, res));

  router.post("/api/routines/:name", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    const name = String(req.params.name || "").trim();
    if (!name || !/^[a-zA-Z0-9_-]{2,49}$/.test(name)) {
      return res.status(400).json({ ok: false, error: "Invalid routine name." });
    }
    if (!deps.runRoutine) {
      return res.status(503).json({ ok: false, error: "Routine runner unavailable." });
    }
    const result = await deps.runRoutine(userId, name);
    return res.status(result.status || (result.ok ? 200 : 500)).json(result);
  });

  router.post("/api/stop-all", async (req: Request, res: Response) => {
    const userId = deps.getUserId(req);
    if (!deps.stopAll) {
      return res.status(503).json({ ok: false, error: "Stop-all handler unavailable." });
    }
    const result = await deps.stopAll(userId);
    return res.json(result);
  });

  return router;
}
