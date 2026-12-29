import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

test("optional Work board registers a page and sorts only actionable rounds", async () => {
  const source = readFileSync(new URL("../../../../extensions/work-board/gui/index.js", import.meta.url));
  const board = await import("data:text/javascript;base64," + source.toString("base64"));
  let page: { id: string; label: string } | undefined;
  board.activate({
    pages: {
      register: (item: typeof page) => {
        page = item;
      },
    },
  });
  assert.equal(page?.id, "overview");
  assert.equal(page?.label, "Work 看板");
  const rows = ["running", "completed", "awaiting_approval", "failed", "paused", "planning", "cancelled"].map(
    (status, i) => ({ status, updated_at: String(i) }),
  );
  assert.deepEqual(
    board.lanes(rows).map(([, items]: [string, typeof rows]) => items.map((r) => r.status)),
    [["awaiting_approval"], ["paused", "failed"], ["planning", "running"]],
  );
});
