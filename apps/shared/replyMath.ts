// Share delimiters without changing either Markdown parser's numbered captures.
// Code spans win at an earlier offset, and a literal \$ is consumed as one token.
const mathToken = /(?<escapedDollar>\\\$)|(?<math>\$\$[^\n$]+?\$\$|\$(?![\s$])(?:\\[^\n]|[^\\$`\n])*(?:\\[^\n]|[^\\$`\s])\$(?!\d)|\\\([^\n]+?\\\)|\\\[[^\n]+?\\\])/;

export function withMath(tokens: RegExp) {
  return new RegExp(tokens.source + "|" + mathToken.source, tokens.flags);
}

const MAX_TEX_LENGTH = 8192;
export const displayStart = /^(?:\$\$|\\\[)/;

// Don't swallow the next paragraph or code fence while a formula is streaming.
export function displayEnd(lines: string[], start: number): number | undefined {
  const close = lines[start].trim().startsWith("$$") ? "$$" : "\\]";
  let length = 0;
  for (let i = start; i < lines.length && length <= MAX_TEX_LENGTH; i++) {
    const line = lines[i].trim();
    if (!line || /^(?:`{3,}|~{3,})/.test(line)) break;
    length += lines[i].length + 1;
    if (line.endsWith(close) && (i !== start || line.length > 4)) return i;
  }
}

// Both clients load KaTeX from their own bundle and retain the TeX on
// failure. Native MathML scales with text and requires no extra web fonts.
type MathModule = {
  render: (tex: string, el: HTMLElement, options: {
    output: "mathml"; displayMode: boolean; trust: false;
    throwOnError: true; maxExpand: number; maxSize: number;
  }) => void;
};

export function mathProps(source: string, load: () => Promise<MathModule>) {
  const display = source.startsWith("$$") || source.startsWith("\\[");
  const width = source.startsWith("$") && !display ? 1 : 2;
  const tex = source.slice(width, -width).trim();
  return {
    className: display ? "reply-math display" : "reply-math",
    ref(el: HTMLSpanElement | null) {
      if (!el) return;
      el.textContent = source;
      if (!tex || tex.length > MAX_TEX_LENGTH) return;
      let current = true;
      void load().then(({ render }) => {
        if (!current) return;
        render(tex, el, {
          output: "mathml", displayMode: display, trust: false,
          throwOnError: true, maxExpand: 300, maxSize: 20,
        });
      }).catch(() => {
        if (current) el.textContent = source;
      });
      return () => { current = false; };
    },
  };
}
