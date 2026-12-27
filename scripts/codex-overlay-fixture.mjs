// Called only by the ignored live test. Both snapshots share a fresh in-memory key.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { rehearsalKeys } from "./ui-package.mjs";
import { buildOverlay, signedBase, stage } from "./codex-overlay.mjs";

const [vendorDir, out, minimum] = process.argv.slice(2);
const keys = rehearsalKeys();
const a = buildOverlay(signedBase(vendorDir), "1.0.0", minimum, ["low", "high"], keys);
const b = buildOverlay(JSON.parse(a.index), "2.0.0", minimum, ["minimal", "medium", "xhigh"], keys);
stage(join(out, "1.0.0"), a);
stage(join(out, "2.0.0"), b);
writeFileSync(join(out, "test.pub"), Buffer.from(keys.pub, "base64"));
