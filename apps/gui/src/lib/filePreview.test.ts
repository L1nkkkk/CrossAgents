import assert from "node:assert/strict";
import { test } from "node:test";
import { binaryPreview, columnName, delimited, MAX_COLUMNS, MAX_ROWS, parseJsonText, textPreview } from "./filePreview.ts";

test("select preview by final extension and leave source formats readable", () => {
  assert.equal(binaryPreview("a.b/pic.JPEG"), "image");
  assert.equal(binaryPreview("C:\\project\\A.XLSX"), "xlsx");
  assert.equal(binaryPreview("pic.png.txt"), undefined);
  assert.equal(binaryPreview("drawing.svg"), undefined);
  assert.equal(binaryPreview("report.doc"), undefined);
  assert.equal(textPreview("notebook.IPYNB"), "notebook");
  assert.equal(textPreview("logs.ndjson"), "jsonl");
  assert.equal(textPreview("drawing.svg"), "svg");
  assert.equal(textPreview("graph.mmd"), "mermaid");
});

test("CSV and TSV preserve multi-line fields, escapes, empty columns and formula text", () => {
  assert.deepEqual(delimited('\ufeff"中,文","A""B",\r\n"1\r\n2",007,=1+2\r\n', ",").rows,
    [["中,文", 'A"B', ""], ["1\n2", "007", "=1+2"]]);
  assert.deepEqual(delimited('a\t"b\tc"\t', "\t").rows, [["a", "b\tc", ""]]);
  assert.deepEqual(delimited("", ",").rows, []);
  assert.throws(() => delimited('"a', ","), /引号/);
});

test("limit wide, long and dense tables and use spreadsheet column names", () => {
  assert.deepEqual([0, 25, 26, 51, 52, 701, 702].map(columnName), ["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]);
  assert.equal(delimited("x\n".repeat(MAX_ROWS), ",").limited, false);
  assert.equal(delimited("x\n".repeat(MAX_ROWS + 1), ",").limited, true);
  assert.equal(delimited(",".repeat(MAX_COLUMNS), ",").rows[0].length, MAX_COLUMNS);
  assert.equal(delimited((",".repeat(100) + "\n").repeat(500), ",").limited, true);
});

test("JSONL preserves array records, skips blank lines and reports the original line number", () => {
  assert.deepEqual(parseJsonText('\ufeff[1,2]\n\nnull\n{"a":1}\r\n', true), [[1, 2], null, { a: 1 }]);
  assert.throws(() => parseJsonText("true\n\nbad", true), /第 3 行/);
  assert.deepEqual(parseJsonText('\ufeff{"a":1}', false), { a: 1 });
});
