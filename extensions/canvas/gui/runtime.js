// The desktop extension, PWA and standalone export use exactly the same renderer.
// Keep this function closed over browser primitives only. Never interpret message code.
export function mountCanvas(container, text, state = new Map()) {
  const root = container.shadowRoot || container.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
*{box-sizing:border-box}
main{color-scheme:dark;--bg:#111316;--fg:#f0f3f8;--line:#2a3039;--muted:#a1adbc;--blue:#60acff;--gold:#f4a562;--panel:#191d23}
main{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:930px;margin:auto;padding:18px 20px 16px;border-radius:12px;overflow-wrap:anywhere}
header,.row,.head{display:flex;align-items:center;justify-content:space-between;gap:12px}
h1,h2,p{margin:0}h1{font-size:19px;letter-spacing:.02em}h2{font-size:18px}
p,small,.sub{color:var(--muted);font-size:13px}
button{cursor:pointer;border:none;color:inherit;font:inherit;background:none;padding:0}
.action{border:1px solid var(--line);border-radius:20px;padding:5px 14px;color:var(--muted);font-size:13px}
.action:hover{background:var(--line);color:var(--fg)}
.control{padding:15px 22px 11px;margin:20px 0 0;border:1px solid var(--line);border-radius:16px;background:var(--panel)}
output{font-size:20px;font-weight:650;margin-left:8px;color:var(--blue);font-family:Consolas,monospace}
#blend{font:14px Consolas,monospace;color:var(--muted)}
input{display:block;margin:9px 0 0;width:100%;height:22px;appearance:none;background:transparent;cursor:pointer;--progress:41.25%}
input::-webkit-slider-runnable-track{background:linear-gradient(to right,var(--blue) var(--progress),#3f4856 var(--progress));height:4px;border-radius:4px}
input::-webkit-slider-thumb{appearance:none;width:17px;height:17px;background:#fff;box-shadow:0 0 0 4px #71acff28;border-radius:50%;margin-top:-6.5px}
input::-moz-range-track{height:4px;background:#48515e}input::-moz-range-progress{height:4px;background:var(--blue)}
#ticks{display:flex;justify-content:space-between;margin:0 -3px}
#ticks button{font:12px/24px Consolas,monospace;color:var(--muted);width:22px}
#ticks button:hover,#ticks button.on{color:var(--blue);font-weight:700}
section{padding:18px 0 7px;border-bottom:1px solid var(--line)}
.head h2{display:flex;align-items:center;gap:11px}
.head h2:before{content:"";height:14px;width:4px;background:var(--blue);border-radius:4px}
#ramp h2:before{background:var(--gold)}
.head h2 span{font-weight:400;color:var(--muted);font-size:13px}
.head small{background:var(--panel);padding:3px 10px;border-radius:7px}
svg{display:block;width:100%;margin-top:4px;overflow:visible}
svg text{fill:var(--fg);font:14px "Segoe UI","Microsoft YaHei",sans-serif}
svg text.dim{fill:var(--muted);font-size:13px}
svg text.strong{font-weight:650}
#key{padding:15px 0 6px;font-size:14px}
#key b{color:var(--blue);font-weight:600}
#key b:last-child{color:var(--gold)}
details{margin-top:10px;font-size:13px;color:var(--muted)}
summary{width:fit-content;cursor:pointer}
details p{padding-top:6px}
@container(max-width:600px){
 main{padding:12px}h1{font-size:19px}.head h2{font-size:16px;gap:6px}.head h2 span{display:none}
 .control{padding:12px 13px 6px}#blend{font-size:12px}output{font-size:17px;margin-left:3px}
 .row{gap:4px;flex-wrap:wrap}.head small{font-size:12px}header p{font-size:12px}.action{padding:4px 10px}
}

  :host{display:block;min-width:0;container-type:inline-size}
  header{flex-wrap:wrap;align-items:flex-start}
  header>div:first-child{flex:1 1 155px}
  .buttons{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  .action{padding:4px 10px}
  button:focus-visible,input:focus-visible{outline:2px solid var(--blue)}
  .action[aria-pressed=false]{opacity:.55;text-decoration:line-through}
  #footer{margin:10px 0 0}
  canvas{display:block;max-width:100%;touch-action:pan-y}
  .chart{position:relative;margin:15px 0 4px}
  .legend{display:flex;flex-wrap:wrap;gap:9px;align-items:center;margin-top:12px}
  .legend .action{border-radius:9px}
  .keyline{padding:10px 0 0;color:var(--muted);font-size:13px}
  .keyline b{color:var(--fg);margin-right:10px}
  #cursor{height:auto;margin:6px 0;width:100%;accent-color:var(--blue)}
  .ctrl{padding:9px 0;flex:1;min-width:140px}
  .ctrl span{color:var(--muted);font-size:13px}
  .ctrl output{font-size:16px}
  .ctrl input{margin:5px 0 0}
  #vars{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(175px,100%),1fr));gap:0 20px}
  .story{border-left:2px solid var(--blue);padding:4px 12px;margin:10px 0}
  @container(max-width:460px){.action{font-size:12px;padding:4px 7px}h1{font-size:16px}.buttons{gap:4px}}
  `;
  const main = document.createElement("main");
  root.replaceChildren(style, main);
  const el = (id) => root.getElementById(id);
  const requireValue = (ok) => {
    if (!ok) throw Error("invalid canvas");
  };
  const number = (n, limit = 1e12) => {
    requireValue(Number.isFinite(n) && Math.abs(n) <= limit);
    return n;
  };
  const str = (s, max = 100) => {
    requireValue(typeof s === "string" && s.length <= max);
    return s;
  };
  const array = (v, max, min = 1) => {
    requireValue(Array.isArray(v) && v.length >= min && v.length <= max);
    return v;
  };
  const colors = ["#60acff", "#f4a562", "#56ceaf", "#bb9cff", "#f080a1", "#c9d377"];
  const button = (parent, title, click) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "action";
    b.textContent = title;
    b.onclick = click;
    parent.append(b);
    return b;
  };
  const fmt = (x) => Number(x.toPrecision(5)).toString();
  let refresh,
    spec,
    disposed = false;
  const cleanup = [];
  function stop() {
    for (const fn of cleanup.splice(0)) fn();
  }
  function fail() {
    stop();
    refresh = null;
    main.textContent = "暂时无法绘制。请查看源码，检查 JSON、数据范围和图形类型。";
  }
  function render() {
    if (disposed) return;
    try {
      refresh?.();
    } catch {
      fail();
    }
  }
  function start() {
    stop();
    requireValue(typeof text === "string" && text.length <= 65536);
    spec = JSON.parse(text);
    requireValue(spec && typeof spec === "object" && (spec.version === undefined || spec.version === 1));
    // Only fixed templates and computed, finite numeric geometry are used as markup.
    main.innerHTML =
      '<header><div><h1 id="title"></h1><p id="subtitle"></p></div><div class="buttons" id="actions"></div></header><div id="content"></div><p id="footer"></p>';
    const titles = new Map([
      ["lod", "单链的两种读法"],
      ["chart", "数据对比"],
      ["plot", "函数图像"],
      ["scene", "交互图解"],
      ["mesh", "三维线框"],
    ]);
    requireValue(titles.has(spec.type));
    el("title").textContent = str(spec.title ?? titles.get(spec.type));
    el("subtitle").textContent = str(
      spec.subtitle ?? (spec.type === "lod" ? "同一条 BC7 链 · 同一 UV · AF1" : ""),
      200,
    );
    el("footer").textContent = str(spec.caption ?? "", 600);
    button(el("actions"), "复位", () => {
      state.clear();
      try {
        start();
      } catch {
        fail();
      }
    });
    button(el("actions"), "导出 HTML", save);
    if (spec.type === "lod") refresh = lod();
    else if (spec.type === "mesh") refresh = mesh();
    else if (spec.type === "scene") refresh = scene();
    else refresh = chart();
    render();
  }
  function save() {
    // Encode even '<' and '>' in untrusted JSON so it cannot terminate the script.
    const lit = JSON.stringify(text).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
    const src = mountCanvas.toString();
    const html =
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><title>CrossAgents Canvas</title><body style="margin:0;background:#111316"><div id="canvas"></div><script>(' +
      src +
      ')(document.getElementById("canvas"),' +
      lit +
      ");<" +
      "/script></body></html>";
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "CrossAgents-Canvas.html";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }
  function lod() {
    el("content").innerHTML = `
<div class="control"><div class="row"><label for="lod">屏幕 LOD <output id="num" for="lod">4.125</output></label><span id="blend"></span></div>
<input type="range" id="lod" min="0" max="10" step="0.125" value="4.125" aria-label="屏幕 LOD"><div id="ticks"></div></div>
<section><div class="head"><h2>Pure <span>单次采样</span></h2><small id="aCount"></small></div><svg id="pure" role="img" aria-label="Pure 采样路径"></svg></section>
<section id="ramp"><div class="head"><h2>Ramp05 <span>相邻层差分</span></h2><small id="bCount"></small></div><svg id="diff" role="img" aria-label="Ramp05 主读取与底图路径"></svg></section>
<div id="key" aria-live="polite"></div>
<p>层下方是 Mip 插值权重。蓝色代表主读取，橙色代表更粗一级的底图。矩阵每列对应一个输出通道。</p>
<details><summary>查看计算方法和示例假设</summary><p>演示假设从 1024² 的 F0 开始，到 1² 的 F10 为止。对每次查询，取 LOD 的整数部分 i 和小数部分 t，读取 Fᵢ 与 Fᵢ₊₁，权重为 1 − t 和 t。底图查询使用 LOD + 1，上限为 10。层数只统计权重大于零的不同层。示意图没有采集实际 GPU 访存或执行模型推理。</p></details>
`;

    const input = el("lod"),
      B = "#60acff",
      O = "#f4a562",
      M = "#8c9aab";
    const label = (x, y, s, cls = "", anchor = "middle", color = "") =>
      '<text x="' +
      x +
      '" y="' +
      y +
      '" class="' +
      cls +
      '" text-anchor="' +
      anchor +
      '" style="fill:' +
      color +
      '">' +
      s +
      "</text>";
    const rect = (x, y, w, h, c, r = 1, op = 1) =>
      '<rect x="' +
      x +
      '" y="' +
      y +
      '" width="' +
      w +
      '" height="' +
      h +
      '" rx="' +
      r +
      '" fill="' +
      c +
      '" opacity="' +
      op +
      '"/>';
    const wire = (x, y, X, Y, c, op = 1) =>
      '<g stroke="' +
      c +
      '" opacity="' +
      op +
      '" fill="none" stroke-width="1.5" stroke-linecap="round"><path d="M' +
      x +
      " " +
      y +
      " H" +
      (x + X) / 2 +
      " V" +
      Y +
      " H" +
      X +
      '"/><path d="M' +
      (X - 5) +
      " " +
      (Y - 4) +
      ' l5 4 -5 4"/></g>';
    const pct = (t) => +(t * 100).toFixed(1) + "%";
    const sample = (d) => {
      d = Math.min(d, 10);
      const i = Math.floor(d),
        t = d - i;
      return [
        [i, 1 - t],
        [Math.min(10, i + 1), t],
      ];
    };
    const cells = (x, y, w, h, c, s = 8) =>
      Array.from({ length: w * h }, (_, i) =>
        rect(x + (i % w) * s, y + Math.floor(i / w) * s, s - 1.2, s - 1.2, c, 1, 0.6 + ((i * 17) % 7) / 22),
      ).join("");
    function layer(x, y, [i, t], color) {
      let grid = '<g transform="translate(' + x + " " + y + ') matrix(.94 .23 -.66 .69 0 0)">';
      grid += rect(-18, -18, 36, 36, color, 1, 0.23);
      for (let p = -18; p <= 18; p += 9)
        grid +=
          '<path d="M-18 ' +
          p +
          "h36 M" +
          p +
          ' -18v36" fill="none" stroke="' +
          color +
          '" stroke-width=".85"/>';
      grid += "</g>";
      return (
        '<g opacity="' +
        (t ? 1 : 0.32) +
        '">' +
        label(x, y - 26, "F" + i, "strong") +
        grid +
        label(x, y + 33, (1024 >> i) + "²", "dim") +
        label(x, y + 51, pct(t), "strong", "middle", color) +
        "</g>"
      );
    }
    function channels(x, y) {
      return ["底色", "法线", "R / M / AO"]
        .map(
          (v, i) => cells(x, y - 21 + i * 18, 3, 1, M, 8) + label(x + 31, y - 13 + i * 18, v, "dim", "start"),
        )
        .join("");
    }
    function draw(svg, main, base, small) {
      const two = !!base,
        W = small ? 352 : 844,
        H = small ? (two ? 358 : 231) : two ? 230 : 126;
      svg.setAttribute("viewBox", "0 0 " + W + " " + H);
      let html = "";
      for (const [idx, pair] of (two ? [main, base] : [main]).entries()) {
        const c = idx ? O : B,
          y = idx ? 164 : 50,
          fx = small ? 249 : 321;
        for (let k = 0; k < 2; k++) html += layer((small ? 37 : 63) + k * (small ? 83 : 116), y, pair[k], c);
        html +=
          wire(small ? 161 : 223, y, fx - 11, y, c) +
          label(fx + 19, y + 35, two ? (idx ? "底图" : "主读取") : "特征", "dim");
        for (let k = 0; k < 4; k++) html += rect(fx + 11 * k, y - 10, 8.5, 20, c, 1.8, 0.63 + 0.11 * k);
      }
      const mx = small ? 83 : 593,
        my = small ? (two ? 295 : 171) : two ? 107 : 50,
        cy = two ? 32 : 16;
      if (small) {
        html +=
          '<path d="M297 50 H333 V' +
          (my - cy - 23) +
          ' H89 v18 l-4 -5 m4 5 l4 -5" fill="none" stroke="' +
          B +
          '" stroke-width="1.5"/>';
        if (two)
          html +=
            '<path d="M297 164 H312 V224 H65 V311 H76 l-4 -4 m4 4 l-4 4 M312 164V66 l-4 5 m4-5 4 5" fill="none" stroke="' +
            O +
            '" stroke-width="1.5"/><circle cx="312" cy="50" r="10" fill="#191d23" stroke="#a0adbb"/>' +
            label(312, 55, "−", "strong");
      } else if (two) {
        html += wire(379, 50, 485, 50, B) + wire(511, 50, 580, 91, B) + wire(379, 164, 580, 123, O);
        html +=
          '<path d="M498 123V65l-4 5m4-5 4 5" fill="none" stroke="' +
          O +
          '" stroke-width="1.5"/><circle cx="498" cy="123" r="3.4" fill="' +
          O +
          '"/><circle cx="498" cy="50" r="11" fill="#191d23" stroke="#a0adbb"/>' +
          label(498, 55, "−", "strong") +
          label(498, 25, "相邻层差分", "dim");
      } else html += wire(379, 50, 580, 50, B);
      html += label(mx + 36, my - cy - 8, two ? "8 → 9" : "4 → 9", "strong") + cells(mx, my - cy, 9, 4, B);
      if (two) html += cells(mx, my, 9, 4, O);
      html +=
        label(mx + 36, my + cy + 20, "共享仿射层", "dim") +
        wire(mx + 80, my, small ? 210 : 711, my, M) +
        channels(small ? 220 : 725, my);
      svg.innerHTML = html;
    }
    function update() {
      state.set("lod", +input.value);
      const d = +input.value,
        a = sample(d),
        b = sample(d + 1),
        small = el("pure").clientWidth < 590;
      input.style.setProperty("--progress", d * 10 + "%");
      el("num").textContent = d.toFixed(3);
      const ids = (p) => [...new Set(p.filter((x) => x[1]).map((x) => x[0]))];
      const list = (p) =>
        ids(p)
          .map((i) => "F" + i)
          .join(" + ");
      el("blend").textContent = a
        .filter((x) => x[1])
        .map(([i, t]) => "F" + i + " × " + pct(t))
        .join(" + ");
      el("aCount").textContent = "1 次查询 · " + ids(a).length + " 个有效层";
      el("bCount").textContent = "2 次查询 · " + ids([...a, ...b]).length + " 个有效层";
      el("key").innerHTML = "主读取使用 <b>" + list(a) + "</b>，Ramp05 另外读取 <b>" + list(b) + "</b>。";
      for (const btn of el("ticks").children) btn.classList.toggle("on", +btn.textContent === Math.floor(d));
      draw(el("pure"), a, null, small);
      draw(el("diff"), a, b, small);
    }
    for (let i = 0; i <= 10; i++) {
      const btn = document.createElement("button");
      btn.textContent = i;
      btn.onclick = () => {
        input.value = i;
        update();
      };
      el("ticks").append(btn);
    }

    input.value = String(state.get("lod") ?? number(spec.value ?? 4.125, 10));
    input.oninput = render;
    return update;
  }

  // Numeric expressions only. No property access, assignment, closures or
  // user-defined calls. Compile once, bound both tree size and sample count.
  function expression(src, vars) {
    if (typeof src === "number") {
      number(src);
      return () => src;
    }
    const tokens = str(src, 200).match(/\d+(?:\.\d+)?|[a-z][a-z0-9_]*|[^\s]/g);
    array(tokens, 80);
    const fns = new Map(
      ["sin", "cos", "tan", "abs", "sqrt", "exp", "log", "floor", "ceil", "round"].map((k) => [k, Math[k]]),
    );
    let pos = 0;
    function parse(min) {
      const t = tokens[pos++];
      let left;
      if (t === "(") {
        left = parse(0);
        requireValue(tokens[pos++] === ")");
      } else if (t === "-") {
        const r = parse(3);
        left = (x) => -r(x);
      } else if (t === "x") left = (x) => x;
      else if (t === "pi") left = () => Math.PI;
      else if (vars.has(t)) left = () => vars.get(t);
      else if (fns.has(t)) {
        requireValue(tokens[pos++] === "(");
        const val = parse(0),
          fn = fns.get(t);
        requireValue(tokens[pos++] === ")");
        left = (x) => fn(val(x));
      } else {
        const n = number(Number(t));
        left = () => n;
      }
      for (;;) {
        const op = tokens[pos];
        const prec = op === "+" || op === "-" ? 1 : op === "*" || op === "/" ? 2 : op === "^" ? 3 : -1;
        if (prec < min) break;
        pos++;
        const a = left,
          b = parse(prec + (op === "^" ? 0 : 1));
        if (op === "+") left = (x) => a(x) + b(x);
        if (op === "-") left = (x) => a(x) - b(x);
        if (op === "*") left = (x) => a(x) * b(x);
        if (op === "/") left = (x) => a(x) / b(x);
        if (op === "^") left = (x) => Math.pow(a(x), b(x));
      }
      return left;
    }
    const result = parse(0);
    requireValue(pos === tokens.length);
    return result;
  }
  function controls(defs, vars) {
    const panel = el("vars");
    for (const c of array(defs, 6, 0)) {
      const key = str(c.id, 16);
      requireValue(/^[a-z][a-z0-9_]*$/.test(key) && key !== "pi" && key !== "x" && !vars.has(key));
      const lo = number(c.min),
        hi = number(c.max),
        step = number(c.step ?? (hi - lo) / 100);
      requireValue(lo < hi && step > 0 && (hi - lo) / step <= 1e6);
      const label = document.createElement("label");
      label.className = "ctrl";
      label.innerHTML = '<span></span><output></output><input type="range">';
      panel.append(label);
      label.firstChild.textContent = str(c.label ?? key, 48);
      const input = label.lastChild;
      input.min = lo;
      input.max = hi;
      input.step = step;
      input.value = state.get("var:" + key) ?? number(c.value ?? lo);
      input.setAttribute("aria-label", label.firstChild.textContent);
      const apply = () => {
        const v = Number(input.value);
        vars.set(key, v);
        state.set("var:" + key, v);
        label.children[1].textContent = fmt(v);
        input.style.setProperty("--progress", (100 * (v - lo)) / (hi - lo) + "%");
      };
      apply();
      input.oninput = () => {
        apply();
        render();
      };
    }
  }
  function surface() {
    const area = el("content");
    area.innerHTML =
      '<div id="vars"></div><div class="legend" id="legend"></div><div class="chart"><canvas id="graph" role="img"></canvas></div><div id="below"></div>';
    const canvas = el("graph"),
      ctx = canvas.getContext("2d");
    canvas.setAttribute("aria-label", el("title").textContent);
    return {
      canvas,
      ctx,
      resize(height) {
        const width = Math.max(200, Math.min(1200, area.clientWidth)),
          scale = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        canvas.style.width = width + "px";
        canvas.style.height = "auto";
        canvas.style.margin = "auto";
        ctx.scale(scale, scale);
        ctx.font = "12px system-ui,sans-serif";
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        return width;
      },
    };
  }
  function chart() {
    const plot = spec.type === "plot",
      bar = !plot && spec.mode === "bar";
    const { canvas, ctx, resize } = surface();
    const vars = new Map();
    controls(spec.controls ?? [], vars);
    const series = array(spec.series, 6).map((s, i) => ({
      name: str(s.name ?? s.expr ?? "系列 " + (i + 1), 64),
      color: colors[i],
      calc: plot ? expression(s.expr, vars) : null,
      points: plot ? null : array(s.values, 512).map((v) => number(v)),
      show: state.get("show" + i) ?? true,
    }));
    const count = plot ? 201 : series[0].points.length;
    if (!plot) requireValue(series.every((s) => s.points.length === count));
    const lo = number(spec.min ?? -5),
      hi = number(spec.max ?? 5);
    requireValue(lo < hi);
    const labels = plot
      ? Array.from({ length: count }, (_, i) => lo + ((hi - lo) * i) / (count - 1))
      : spec.labels
        ? array(spec.labels, count, count).map((v) => str(String(v), 32))
        : Array.from({ length: count }, (_, i) => i + 1);
    const name = (i) => (typeof labels[i] === "number" ? fmt(labels[i]) : labels[i]);
    series.forEach((s, i) => {
      const b = button(el("legend"), s.name, () => {
        if (s.show && series.filter((v) => v.show).length === 1) return;
        s.show = !s.show;
        state.set("show" + i, s.show);
        b.setAttribute("aria-pressed", s.show);
        render();
      });
      b.style.color = s.color;
      b.setAttribute("aria-pressed", s.show);
    });
    el("below").innerHTML =
      '<input aria-label="选择数据点" type="range" id="cursor" min="0" step="1"><div class="keyline" id="legendValue"></div>';
    const cursor = el("cursor");
    cursor.max = count - 1;
    cursor.value = state.get("cursor") ?? (plot ? 100 : count - 1);
    cursor.oninput = render;
    let gap = 1,
      left = 0;
    const select = (e) => {
      const r = canvas.getBoundingClientRect();
      const v = Math.round((((e.clientX - r.left) * canvas.clientWidth) / r.width - left) / gap);
      if (+cursor.value !== v) {
        cursor.value = v;
        render();
      }
    };
    canvas.onpointerdown = select;
    canvas.onpointermove = select;
    return () => {
      const w = resize(260),
        right = w - 30,
        bottom = 228,
        top = 12;
      const shown = series.filter((s) => s.show);
      for (const s of shown) if (plot) s.points = labels.map((x) => s.calc(x));
      const valid = (v) => Number.isFinite(v) && Math.abs(v) <= 1e12;
      const all = shown.flatMap((s) => s.points.filter(valid));
      if (bar) all.push(0);
      let low = all.length ? Math.min(...all) : -1,
        high = all.length ? Math.max(...all) : 1;
      if (low === high) {
        const pad = Math.max(1, Math.abs(low) * 0.05);
        low -= pad;
        high += pad;
      }
      gap = (right - 55) / Math.max(1, bar ? count : count - 1);
      left = 55 + (bar || count === 1 ? gap / 2 : 0);
      const x = (i) => left + gap * i,
        y = (v) => bottom - ((bottom - top) * (v - low)) / (high - low);
      ctx.textAlign = "right";
      for (let j = 0; j <= 4; j++) {
        const py = bottom - ((bottom - top) * j) / 4;
        ctx.fillStyle = "#303742";
        ctx.fillRect(54, py, right - 54, 1);
        ctx.fillStyle = "#aab5c2";
        ctx.fillText(fmt(low + ((high - low) * j) / 4), 50, py + 4, 48);
      }
      ctx.textAlign = "center";
      const ticks = Math.min(count, Math.max(2, Math.floor((right - 50) / 66)));
      for (let i = 0; i < ticks; i++) {
        const k = Math.round((i * (count - 1)) / Math.max(1, ticks - 1));
        ctx.fillText(name(k), x(k), 249, 56);
      }
      const active = +cursor.value;
      state.set("cursor", active);
      cursor.style.setProperty("--progress", (100 * active) / Math.max(1, count - 1) + "%");
      ctx.fillStyle = "#637288";
      ctx.fillRect(x(active), top, 1, bottom - top);
      const info = el("legendValue");
      info.textContent = (plot ? "x = " : "") + name(active) + "　";
      shown.forEach((s, j) => {
        ctx.fillStyle = ctx.strokeStyle = s.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        let drawing = false;
        s.points.forEach((v, i) => {
          if (!valid(v)) {
            drawing = false;
            return;
          }
          if (bar) {
            const size = (gap * 0.76) / shown.length;
            ctx.fillRect(x(i) - gap * 0.38 + j * size, y(0), Math.max(0.4, size - 1), y(v) - y(0));
          } else {
            if (drawing) ctx.lineTo(x(i), y(v));
            else ctx.moveTo(x(i), y(v));
            drawing = true;
          }
        });
        ctx.stroke();
        const value = s.points[active];
        if (valid(value) && !bar) {
          ctx.beginPath();
          ctx.arc(x(active), y(value), 4, 0, 2 * Math.PI);
          ctx.fill();
        }
        const b = document.createElement("b");
        b.style.color = s.color;
        b.textContent = s.name + " " + (valid(value) ? fmt(value) : "未定义");
        info.append(b);
      });
    };
  }

  function scene() {
    const { canvas, ctx, resize } = surface();
    const vars = new Map();
    controls(spec.controls ?? [], vars);
    const w = number(spec.width ?? 640, 1600),
      h = number(spec.height ?? 300, 1200);
    requireValue(w >= 160 && h >= 80 && h <= 2 * w);
    const frames = array(spec.frames ?? [{ items: spec.items }], 60).map((frame) => {
      const items = array(frame.items, 120).map((item) => {
        requireValue(["text", "circle", "rect", "line", "arrow"].includes(item.kind));
        const coords = array(item.at, 4, 2).map((n) => expression(n, vars));
        const len = item.kind === "text" ? 2 : item.kind === "circle" ? 3 : 4;
        requireValue(coords.length === len);
        const value = item.value === undefined ? null : expression(item.value, vars);
        const color = colors[item.color] ?? "#e4e9f1";
        requireValue(
          item.color === undefined || (Number.isInteger(item.color) && item.color >= 0 && item.color < 6),
        );
        return { kind: item.kind, coords, color, value, text: str(item.text ?? "", 100) };
      });
      return { items, note: str(frame.note ?? "", 300) };
    });
    requireValue(frames.reduce((sum, f) => sum + f.items.length, 0) <= 800);
    let step = state.get("step") ?? 0,
      timer,
      play,
      rate = 1;
    const next = (delta) => {
      step = (step + delta + frames.length) % frames.length;
      state.set("step", step);
      render();
    };
    if (frames.length > 1) {
      const legend = el("legend");
      const schedule = () => {
        clearInterval(timer);
        timer = setInterval(() => {
          const box = canvas.getBoundingClientRect();
          if (!document.hidden && box.bottom > 0 && box.top < innerHeight) next(1);
        }, 800 / rate);
      };
      button(legend, "上一步", () => next(-1));
      play = button(legend, "播放", () => {
        if (timer) {
          clearInterval(timer);
          timer = null;
          play.textContent = "播放";
          return;
        }
        play.textContent = "暂停";
        schedule();
      });
      button(legend, "下一步", () => next(1));
      const speed = button(legend, "1×", () => {
        rate = rate === 2 ? 0.5 : rate * 2;
        speed.textContent = rate + "×";
        if (timer) schedule();
      });
      cleanup.push(() => clearInterval(timer));
    }
    return () => {
      const width = Math.max(200, Math.min(1060, el("content").clientWidth));
      resize(Math.max(1, (width * h) / w));
      ctx.scale(width / w, width / w);
      ctx.lineWidth = 2.5;
      ctx.font = "17px system-ui,sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const frame = frames[step];
      for (const item of frame.items) {
        const v = item.coords.map((fn) => fn(step));
        if (v.some((n) => !Number.isFinite(n) || Math.abs(n) > 1e5)) continue;
        const [x, y, a, b] = v;
        ctx.strokeStyle = ctx.fillStyle = item.color;
        ctx.beginPath();
        if (item.kind === "text") {
          const result = item.value?.(step);
          ctx.fillText(
            item.text + (result === undefined ? "" : Number.isFinite(result) ? fmt(result) : "—"),
            x,
            y,
          );
        } else if (item.kind === "circle") {
          ctx.arc(x, y, Math.abs(a), 0, Math.PI * 2);
          ctx.fill();
        } else if (item.kind === "rect") {
          ctx.fillRect(x, y, a, b);
        } else {
          ctx.moveTo(x, y);
          ctx.lineTo(a, b);
          if (item.kind === "arrow") {
            const angle = Math.atan2(b - y, a - x);
            for (const delta of [-0.5, 0.5]) {
              ctx.moveTo(a, b);
              ctx.lineTo(a - 10 * Math.cos(angle + delta), b - 10 * Math.sin(angle + delta));
            }
          }
          ctx.stroke();
        }
      }
      el("below").textContent =
        (frames.length > 1 ? step + 1 + " / " + frames.length + "　" : "") + frame.note;
    };
  }
  // Graphics contexts are created only by a click. GPU code is fixed, and
  // input is limited to the validated triangles of this single illustration.
  function triangles(canvas, faces) {
    const layer = document.createElement("canvas");
    const gl = layer.getContext("webgl", { antialias: true, alpha: true });
    requireValue(gl);
    const release = () => gl.getExtension("WEBGL_lose_context")?.loseContext();
    cleanup.push(release);
    const program = gl.createProgram();
    function attach(type, src) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      requireValue(gl.getShaderParameter(shader, gl.COMPILE_STATUS));
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    attach(
      gl.VERTEX_SHADER,
      "attribute vec3 p; varying float z; void main(){gl_Position=vec4(p,1.0);z=0.6-0.4*p.z;}",
    );
    attach(
      gl.FRAGMENT_SHADER,
      "precision mediump float; varying float z; void main(){gl_FragColor=vec4(0.1*z,0.45*z,0.85*z,1.0);}",
    );
    gl.linkProgram(program);
    requireValue(gl.getProgramParameter(program, gl.LINK_STATUS));
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(faces.flat()), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    const pos = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 3, gl.FLOAT, false, 0, 0);
    return (ctx, coords, w) => {
      requireValue(!gl.isContextLost());
      if (layer.width !== canvas.width || layer.height !== canvas.height) {
        layer.width = canvas.width;
        layer.height = canvas.height;
      }
      gl.viewport(0, 0, layer.width, layer.height);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array(coords.flatMap(([x, y, z]) => [(2 * x) / w - 1, 1 - y / 150, -z * 0.95])),
        gl.DYNAMIC_DRAW,
      );
      gl.drawElements(gl.TRIANGLES, faces.length * 3, gl.UNSIGNED_SHORT, 0);
      ctx.drawImage(layer, 0, 0, w, 300);
    };
  }
  function mesh() {
    const points = array(
      spec.points ?? [
        [-1, -1, -1],
        [1, -1, -1],
        [1, 1, -1],
        [-1, 1, -1],
        [-1, -1, 1],
        [1, -1, 1],
        [1, 1, 1],
        [-1, 1, 1],
      ],
      512,
    ).map((p) => array(p, 3, 3).map((v) => number(v, 1e6)));
    const edges = array(
      spec.edges ?? [
        [0, 1],
        [1, 2],
        [2, 3],
        [3, 0],
        [4, 5],
        [5, 6],
        [6, 7],
        [7, 4],
        [0, 4],
        [1, 5],
        [2, 6],
        [3, 7],
      ],
      1024,
    ).map((pair) =>
      array(pair, 2, 2).map((i) => {
        requireValue(Number.isInteger(i) && i >= 0 && i < points.length);
        return i;
      }),
    );
    const norm = Math.max(0.000001, ...points.map((p) => Math.hypot(...p)));
    const { canvas, ctx, resize } = surface(),
      vars = new Map();
    controls(
      [
        { id: "yaw", label: "水平旋转", min: -180, max: 180, value: 32, step: 1 },
        { id: "pitch", label: "俯仰", min: -90, max: 90, value: 21, step: 1 },
        { id: "zoom", label: "缩放", min: 0.25, max: 2, step: 0.05, value: 1 },
      ],
      vars,
    );
    let pointer,
      gpu,
      solid = false,
      toggle;
    const faces = array(
      spec.faces ??
        (spec.points
          ? []
          : [
              [0, 1, 2],
              [2, 3, 0],
              [4, 5, 6],
              [6, 7, 4],
              [0, 1, 5],
              [5, 4, 0],
              [1, 2, 6],
              [6, 5, 1],
              [2, 3, 7],
              [7, 6, 2],
              [3, 0, 4],
              [4, 7, 3],
            ]),
      1024,
      0,
    ).map((face) =>
      array(face, 3, 3).map((i) => {
        requireValue(Number.isInteger(i) && i >= 0 && i < points.length);
        return i;
      }),
    );
    function fallback() {
      solid = false;
      toggle.disabled = true;
      toggle.textContent = "WebGL 不可用 · 已保留线框";
    }
    if (faces.length)
      toggle = button(el("legend"), "显示 WebGL 表面", () => {
        try {
          gpu ??= triangles(canvas, faces);
          solid = !solid;
          toggle.textContent = solid ? "只看线框" : "显示 WebGL 表面";
        } catch {
          fallback();
        }
        render();
      });
    canvas.style.touchAction = "none";
    canvas.style.cursor = "grab";
    canvas.onpointerdown = (e) => {
      canvas.setPointerCapture(e.pointerId);
      pointer = [e.clientX, e.clientY, vars.get("yaw"), vars.get("pitch")];
    };
    canvas.onpointerup = canvas.onpointercancel = () => {
      pointer = null;
    };
    canvas.onpointermove = (e) => {
      if (!pointer) return;
      const [x, y, a, b] = pointer;
      const inputs = el("vars").querySelectorAll("input");
      inputs[0].value = ((a + e.clientX - x + 5400 + 180) % 360) - 180;
      inputs[1].value = b + e.clientY - y;
      for (const input of [inputs[0], inputs[1]]) input.oninput();
    };
    return () => {
      const w = resize(300);
      const angle = (vars.get("yaw") * Math.PI) / 180,
        tilt = (vars.get("pitch") * Math.PI) / 180;
      const coords = points.map(([a, b, c]) => {
        const x = a * Math.cos(angle) + c * Math.sin(angle),
          d = c * Math.cos(angle) - a * Math.sin(angle);
        const y = b * Math.cos(tilt) + d * Math.sin(tilt),
          z = d * Math.cos(tilt) - b * Math.sin(tilt);
        const scale = (vars.get("zoom") * Math.min(142, w * 0.43)) / (norm - z * 0.22);
        return [w / 2 + x * scale, 150 + y * scale, z / norm];
      });
      if (solid) {
        try {
          gpu(ctx, coords, w);
        } catch {
          fallback();
        }
      }
      for (const [a, b] of edges) {
        const [x, y, z] = coords[a],
          [u, v, t] = coords[b];
        ctx.lineWidth = 2;
        ctx.strokeStyle = colors[0];
        ctx.globalAlpha = 0.68 + 0.15 * (z + t);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(u, v);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors[1];
      for (const [x, y] of coords) {
        ctx.beginPath();
        ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      el("below").textContent = "拖动线框旋转 · " + points.length + " 个顶点 · " + edges.length + " 条边";
    };
  }
  try {
    start();
  } catch {
    fail();
  }
  let width = 0;
  const observer = new ResizeObserver((entries) => {
    const w = entries[0].contentRect.width;
    if (w !== width) {
      width = w;
      render();
    }
  });
  observer.observe(container);
  return () => {
    disposed = true;
    observer.disconnect();
    stop();
    root.replaceChildren();
  };
}
