import type { DesktopClientBridge, DesktopClientState } from "@yesimbot/contracts/platforms";
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

/**
 * The app's settings for the page in its window (设置 → 平台 → 客户端). The main process answers only the page it
 * allows the window to show; anything else is refused there. Sandboxed: no Node here, only these calls.
 */
const bridge: DesktopClientBridge = {
  state: () => ipcRenderer.invoke("client:state"),
  setAutostart: (on) => ipcRenderer.invoke("client:autostart", on),
  chooseWorkspace: () => ipcRenderer.invoke("client:workspace"),
  chooseBrowser: (auto) => ipcRenderer.invoke("client:browser", auto === true),
  installExtension: () => ipcRenderer.invoke("client:extension"),
  setPassword: (password) => ipcRenderer.invoke("client:password", password),
  connect: () => ipcRenderer.invoke("client:connect"),
  disconnect: () => ipcRenderer.invoke("client:disconnect"),
  update: () => ipcRenderer.invoke("client:update"),
  notify: (title, body) => ipcRenderer.invoke("client:notify", title, body),
  onState(listener) {
    const handler = (_event: IpcRendererEvent, state: DesktopClientState) => listener(state);
    ipcRenderer.on("client:state", handler);
    return () => void ipcRenderer.off("client:state", handler);
  },
};

// The name is `DESKTOP_CLIENT_GLOBAL`; a literal keeps this sandboxed script free of the contracts package's code.
contextBridge.exposeInMainWorld("anonhubClient", bridge);
