export function retryDelay(attempt: number, jitter = Math.random()) {
  return Math.round(Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) * (0.8 + jitter * 0.2));
}
export function wakeAction(sleptMs: number, networkChanged: boolean, healthyStream: boolean) {
  if (networkChanged || !healthyStream || sleptMs >= 60000) return "reconnect";
  return sleptMs >= 3000 ? "probe" : "keep";
}

export interface ViewportHeightInput {
  isStandalone: boolean;
  physicalH: number;
  layoutH: number;
  safeTop: number;
  visualViewportH?: number;
  innerHeight: number;
}

/**
 * Computes an explicit `--app-height` override when needed, or `null` to use CSS `100%`.
 *
 * - When the iOS software keyboard is open, shrinks to `visualViewport.height`.
 * - Only legacy iOS Home-Screen WebClips installed while `black-translucent` was set start the
 *   WebView at y=0 (`safeTop > 0`) yet hit WebKit's bug where `window.innerHeight` stops
 *   ~statusBarHeight short of the physical bottom edge. Newly installed WebClips without
 *   `black-translucent` start BELOW the status bar (`safeTop === 0`), so `layoutH` is already
 *   the full visible height — forcing `physicalH` there overflows and clips the bottom tab bar.
 */
export function computeAppHeight(input: ViewportHeightInput): string | null {
  const { isStandalone, physicalH, layoutH, safeTop, visualViewportH, innerHeight } = input;
  const keyboardOpen = Boolean(visualViewportH && innerHeight - visualViewportH > 100);
  if (keyboardOpen && visualViewportH) {
    return `${Math.round(visualViewportH)}px`;
  }
  const gap = physicalH - layoutH;
  if (isStandalone && safeTop > 0 && gap > 0 && gap <= safeTop + 24) {
    return `${physicalH}px`;
  }
  return null;
}
