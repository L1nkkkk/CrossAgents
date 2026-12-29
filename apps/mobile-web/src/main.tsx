import { initOffline } from "./offline";
import { computeAppHeight } from "./lifecycle";
import { cacheScope, loadPairing } from "./store";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { startTheme } from "./theme";
import "./styles.css";
import { UpdatePrompt } from "./UpdatePrompt";
import { App } from "./App";

startTheme();

let safeTopProbe: HTMLDivElement | null = null;
function readSafeAreaTop(): number {
  if (!document.body) return 0;
  if (!safeTopProbe) {
    safeTopProbe = document.createElement("div");
    safeTopProbe.style.cssText =
      "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top, 0px);";
    document.body.appendChild(safeTopProbe);
  }
  return parseFloat(getComputedStyle(safeTopProbe).paddingTop) || 0;
}

// Keep `#root` / `.app-shell` fitted to the true visible WebView height across both newly
// installed non-translucent iOS Home-Screen WebClips (`safeTop === 0`) and legacy
// `black-translucent` WebClips (`safeTop > 0`), while still shrinking for the iOS keyboard.
function syncViewportHeight() {
  const root = document.documentElement;
  const vv = window.visualViewport;
  const isStandalone =
    (window.navigator as { standalone?: boolean }).standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches;
  const isPortrait = window.matchMedia("(orientation: portrait)").matches;
  const physicalH = isPortrait
    ? Math.max(window.screen.height, window.screen.width)
    : Math.min(window.screen.height, window.screen.width);
  const layoutH = Math.min(window.innerHeight, root.clientHeight || window.innerHeight);
  const nextHeight = computeAppHeight({
    isStandalone,
    physicalH,
    layoutH,
    safeTop: readSafeAreaTop(),
    visualViewportH: vv?.height,
    innerHeight: window.innerHeight,
  });

  if (nextHeight) {
    root.style.setProperty("--app-height", nextHeight);
    if (vv && window.innerHeight - vv.height > 100 && window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  } else {
    root.style.removeProperty("--app-height");
  }
}

syncViewportHeight();
requestAnimationFrame(syncViewportHeight);
window.addEventListener("resize", syncViewportHeight);
window.addEventListener("pageshow", syncViewportHeight);
window.addEventListener("orientationchange", () => setTimeout(syncViewportHeight, 80));
window.addEventListener("focusout", () => setTimeout(syncViewportHeight, 120));
window.visualViewport?.addEventListener("resize", syncViewportHeight);
window.visualViewport?.addEventListener("scroll", syncViewportHeight);

void initOffline(cacheScope(loadPairing())).then(() => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
    <UpdatePrompt />
  </StrictMode>,
));
