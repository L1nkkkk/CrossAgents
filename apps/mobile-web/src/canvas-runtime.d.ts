declare module "*canvas/gui/runtime.js" {
  export function mountCanvas(el: HTMLElement, text: string, state?: Map<string, unknown>): () => void;
}
