// Test-only producer. Use the real publisher and one throwaway key for all revisions.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { makePackage, rehearsalKeys } from "../../../../../scripts/ui-package.mjs";

const [out, ...builds] = process.argv.slice(2);
const keys = rehearsalKeys();
writeFileSync(join(out, "test.pub"), keys.pub);
const dummy = join(out, "stub");
mkdirSync(join(dummy, "assets"), { recursive: true });
writeFileSync(join(dummy, "index.html"), '<head><!-- Content-Security-Policy ipc: http://ipc.localhost --><script src="./assets/app.js"></script></head><body></body>');
writeFileSync(join(dummy, "assets/app.js"), "/* deliberately never acknowledges startup */");
for (const revision of [1, 2, 3]) {
  const { archive, descriptor } = makePackage(builds[revision - 1] || dummy, "1.2.3", revision, keys);
  writeFileSync(join(out, revision + ".json"), descriptor);
  writeFileSync(join(out, revision + ".caui"), archive);
}
