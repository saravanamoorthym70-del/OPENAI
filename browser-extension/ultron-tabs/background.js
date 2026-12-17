/* Tab titles remain inside the browser. Only close/preserve counts are sent. */
const api = globalThis.browser ?? globalThis.chrome;
let socket;
let retryDelay = 1000;

function connect() {
  // Keep the pairing secret out of the URL, browser history, and access logs.
  socket = new WebSocket("ws://127.0.0.1:8000/v1/browser-tabs/bridge", [
    "ultron.tabs.v1",
    `ultron.tabs.key.${ULTRON_BRIDGE_TOKEN}`,
  ]);
  socket.onopen = () => { retryDelay = 1000; };
  socket.onmessage = async (event) => {
    let command;
    try { command = JSON.parse(event.data); } catch { return; }
    if (command.action !== "close_tabs" || !Array.isArray(command.keep_titles)) return;
    const keep = command.keep_titles.map(x => String(x).toLocaleLowerCase()).filter(Boolean);
    try {
      const win = await api.windows.getLastFocused();
      if (!win?.id) throw new Error("No focused window");
      const tabs = await api.tabs.query({ windowId: win.id });
      const preservedTabs = tabs.filter(tab => keep.some(term => (tab.title || "").toLocaleLowerCase().includes(term)));
      if (!preservedTabs.length) {
        socket.send(JSON.stringify({ type: "result", id: command.id, status: "no_keep_match", closed: 0, preserved: 0 }));
        return;
      }
      const keepIds = new Set(preservedTabs.map(tab => tab.id));
      const closeIds = tabs.filter(tab => !keepIds.has(tab.id)).map(tab => tab.id);
      if (closeIds.length) await api.tabs.remove(closeIds);
      socket.send(JSON.stringify({ type: "result", id: command.id, status: "ok", closed: closeIds.length, preserved: preservedTabs.length }));
    } catch {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "result", id: command.id, status: "error", closed: 0, preserved: 0 }));
    }
  };
  socket.onclose = () => {
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30000);
  };
  socket.onerror = () => socket.close();
}

connect();
