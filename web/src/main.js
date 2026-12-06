import { createApp } from "vue";
import App from "./App.js";
import { state, privateServer, initRouter, applyTheme, loadStatus, loadMailBrief, syncCanvas, syncOutlook, needsLogin, outlookNeedsLogin, toast } from "./store.js";
import { initializeLanguage } from "./i18n.js";
import { installMotion } from "./motion.js";
import { enablePersonalTaskSync, personalTasks } from "./personalTasks.js";

if (location.protocol === "file:") location.replace(`http://127.0.0.1:4173/${location.hash}`);

applyTheme();
initRouter();
if (privateServer) enablePersonalTaskSync(true);
const app = createApp(App);
initializeLanguage(app, state, personalTasks);
installMotion();
app.mount("#app");
loadStatus().then(() => {
  if (!privateServer || state.route !== "settings") return;
  const url = new URL(location.href);
  const connected = url.searchParams.get("connected");
  if (connected !== "canvas" && connected !== "outlook") return;
  url.searchParams.delete("connected");
  history.replaceState(history.state, "", url);
  if (!state.integration.reachable) return;
  if (connected === "canvas" && state.integration.canvas.source === "oauth" && !state.integration.canvas.oauthNeedsLogin) {
    toast("学校 Canvas 已授权");
  } else if (connected === "outlook" && state.integration.outlook.source === "graph" && !state.integration.outlook.needsLogin) {
    toast("学校 Outlook 已授权");
  }
});

setInterval(loadMailBrief, 20_000);
window.addEventListener("focus", loadMailBrief);
document.addEventListener("click", () => (state.profileMenu = false));
setInterval(() => {
  if (privateServer) return loadStatus();
  if (state.integration.canvas.configured && !state.canvasSync.connecting && !needsLogin.value) syncCanvas({ silent: true });
  if (state.integration.outlook.configured && !state.mailSync.connecting && !outlookNeedsLogin.value) syncOutlook({ silent: true });
}, 5 * 60 * 1000);

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}
