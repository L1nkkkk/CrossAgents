import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allowed,
  choose,
  decode,
  draft,
  exportLayout,
  initialLayouts,
  makeSlot,
  modes,
  place,
  relocate,
  removeLayout,
  resolveLayout,
  revise,
  zones,
} from "./workbench.ts";

const spec = { key: "work", title: "Work", modes, locations: zones };
test("only compatible modes are offered and moving respects pins", () => {
  assert.deepEqual(allowed(spec, "statusbar"), ["mini"]);
  assert.deepEqual(allowed({ ...spec, modes: ["full"] }, "left"), []);
  assert.deepEqual(allowed({ ...spec, locations: ["right"] }, "bottom"), []);
  const slots = initialLayouts().layouts[0].slots;
  const original = slots[0];
  assert.equal(relocate(slots, { ...original, pinned: true }, spec, "right"), slots);
  assert.equal(relocate(slots, original, { ...spec, modes: ["full"] }, "statusbar"), slots);
  const moved = relocate(slots, original, spec, "statusbar");
  assert.equal(moved.length, slots.length);
  assert.deepEqual(moved.at(-1), { ...original, zone: "statusbar", mode: "mini" });
  assert.equal(original.zone, "dashboard");
  assert.equal(relocate(moved, moved.at(-1)!, spec, "dashboard", original.id), moved);
});
test("same widget instances have independent placements and order", () => {
  const a = makeSlot("work", "dashboard", "standard"),
    b = makeSlot("work", "dashboard", "compact");
  assert.notEqual(a.id, b.id);
  assert.deepEqual(place([a, b], b, a.id), [b, a]);
  assert.deepEqual(place([a, b], a), [b, a]);
  assert.deepEqual(place([a, b], a, a.id), [a, b]);
});
test("project choices and global choices remain separate, deletion clears dangling bindings", () => {
  const p = initialLayouts();
  p.bindings["/shop"] = "develop";
  const next = choose(choose(p, "command", "/shop"), "focus", "");
  assert.equal(resolveLayout(next, "/shop").id, "command");
  assert.equal(resolveLayout(next, "/other").id, "focus");
  assert.equal(resolveLayout(next, "constructor").id, "focus");
  assert.equal(choose(next, "missing", ""), next);
  const removed = removeLayout(next, "command");
  assert.deepEqual(removed.bindings, {});
  assert.equal(resolveLayout(removed, "/shop").id, "focus");
  assert.deepEqual(decode(JSON.stringify(removed)), removed);
  const one = decode(exportLayout(next.layouts[0]));
  assert.equal(removeLayout(one, one.active), one);
  assert.deepEqual(one.bindings, {});
  assert.equal(one.layouts.length, 1);
});
test("import validates size, ids, bounds and references and keeps only declarative data", () => {
  const p = initialLayouts();
  Object.assign(p.layouts[0].slots[0], { render: "untrusted", href: "https://invalid.example" });
  assert.deepEqual(decode(JSON.stringify(p)), initialLayouts());
  for (const patch of [
    { height: 99 },
    { width: 13 },
    { width: NaN },
    { id: "__proto__" },
    { widget: "javascript:evil" },
    { hidden: 1 },
    { zone: "center" },
    { mode: "bad" },
  ]) {
    const bad = initialLayouts();
    Object.assign(bad.layouts[0].slots[0], patch);
    assert.throws(() => decode(JSON.stringify(bad)));
  }
  for (const patch of [
    { version: 2 },
    { bindings: { a: "missing" } },
    { active: "missing" },
    { layouts: [] },
    { layouts: [p.layouts[0], p.layouts[0]] },
  ]) {
    assert.throws(() => decode(JSON.stringify({ ...p, ...patch })));
  }
  assert.throws(() => decode(" ".repeat(524289)));
  const bad = initialLayouts();
  bad.layouts[0].slots.push(bad.layouts[0].slots[0]);
  assert.throws(() => decode(JSON.stringify(bad)));
});
test("history is bounded, redo is invalidated by edits, cancel leaves source untouched", () => {
  const p = initialLayouts();
  let state = draft(p);
  for (let i = 0; i < 45; i++) state = revise(state, choose(p, i % 2 ? "command" : "focus", ""));
  assert.equal(state.past.length, 40);
  const before = revise(state, "undo");
  assert.equal(revise(before, "redo").present, state.present);
  assert.equal(revise(before, p).future.length, 0);
  assert.equal(p.active, "default");
});
