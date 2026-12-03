"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const PREFIX = "anyswitch:window:";
contextBridge.exposeInMainWorld("anyswitchDesktop", {
  minimize: () => ipcRenderer.invoke(PREFIX + "minimize"),
  toggleMaximize: () => ipcRenderer.invoke(PREFIX + "toggle-maximize"),
  hide: () => ipcRenderer.invoke(PREFIX + "hide"),
  isMaximized: () => ipcRenderer.invoke(PREFIX + "is-maximized"),
  onMaximized: callback => {
    const listener = (_event, maximized) => callback(maximized);
    ipcRenderer.on(PREFIX + "maximized", listener);
    return () => { ipcRenderer.removeListener(PREFIX + "maximized", listener); };
  },
});

// Normal panel links use the system browser. Scripted popups remain disabled.
function openExternalLink(event) {
  if (!event.isTrusted || event.defaultPrevented || (event.type === "auxclick" && event.button !== 1)) return;
  const anchor = event.target?.closest?.('a[target="_blank"][href]');
  if (!anchor || anchor.hasAttribute("download") || anchor.username || anchor.password
    || (anchor.protocol !== "http:" && anchor.protocol !== "https:")) return;
  event.preventDefault();
  void ipcRenderer.invoke(PREFIX + "external-link", anchor.href).catch(console.error);
}
if (location.protocol === "http:" && location.hostname === "127.0.0.1" && location.pathname === "/panel") {
  window.addEventListener("click", openExternalLink);
  window.addEventListener("auxclick", openExternalLink);
}
