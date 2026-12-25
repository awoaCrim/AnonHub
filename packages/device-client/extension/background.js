// The browser's half of the device client's extension link (src/drivers/extension-link.ts): it dials the client on this
// computer and carries out what the client asks, so the browser needs no debugging port. One request at a time per id:
// { id, method, params } is answered with { id, result } or { id, error }; events of attached tabs go out as { tab, method, params }.
const CLIENT = "ws://127.0.0.1:20422/extension";
const PROTOCOL = "1.3";
/** Chrome stops an extension's worker after 30 s without activity. */
const ALIVE_MS = 20_000;
const RECONNECT_MS = 1_000;

let socket;

const describe = ({ id, title, url, pendingUrl }) => ({ id: String(id), title: title ?? "", url: url || pendingUrl || "" });

const methods = {
  tabs: async () => (await chrome.tabs.query({ windowType: "normal" })).map(describe),
  // `background`: in the person's own browser, where their tab and window stay in front.
  open: async ({ url, background }) => {
    const [window] = await chrome.windows.getAll({ windowTypes: ["normal"] });
    if (window) return describe(await chrome.tabs.create({ url, windowId: window.id, active: !background }));
    return describe((await chrome.windows.create({ url, focused: !background })).tabs[0]);
  },
  close: async ({ tab }) => void (await chrome.tabs.remove(Number(tab))),
  attach: async ({ tab }) => void (await chrome.debugger.attach({ tabId: Number(tab) }, PROTOCOL)),
  detach: async ({ tab }) => void (await chrome.debugger.detach({ tabId: Number(tab) })),
  send: ({ tab, method, params }) => chrome.debugger.sendCommand({ tabId: Number(tab) }, method, params),
};

const send = (message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

async function answer({ id, method, params }) {
  try {
    send({ id, result: (await methods[method](params ?? {})) ?? {} });
  } catch (error) {
    send({ id, error: String(error?.message ?? error) });
  }
}

/** Tabs the client left attached: it is gone, so nothing would ever let go of them. */
async function release() {
  for (const target of await chrome.debugger.getTargets())
    if (target.attached && target.tabId) await chrome.debugger.detach({ tabId: target.tabId }).catch(() => {});
}

/** Loaded from the app's folder, its files change when the app updates: the new ones are taken as the client is back. */
async function update() {
  const { version } = await (await fetch(chrome.runtime.getURL("manifest.json"))).json();
  if (version !== chrome.runtime.getManifest().version) chrome.runtime.reload();
}

function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  socket = new WebSocket(CLIENT);
  socket.onopen = () => void update();
  socket.onmessage = ({ data }) => void answer(JSON.parse(data));
  socket.onclose = () => {
    void release();
    setTimeout(connect, RECONNECT_MS);
  };
}

chrome.debugger.onEvent.addListener(({ tabId }, method, params) => send({ tab: String(tabId), method, params }));
chrome.debugger.onDetach.addListener(({ tabId }) => send({ tab: String(tabId), method: "detached" }));
setInterval(() => void chrome.runtime.getPlatformInfo(), ALIVE_MS);
// The browser starts the worker for these; connecting is all it has to do.
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
