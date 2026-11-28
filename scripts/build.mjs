// Builds dist/ for the npm package: the same sources with the TypeScript types stripped.
// Node runs .ts files directly, but refuses to inside node_modules, so the published package ships plain .js.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "src"), dist = join(root, "dist");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
process.removeAllListeners("warning"); // stripTypeScriptTypes is still marked experimental
for (const file of readdirSync(source).filter((name) => name.endsWith(".ts"))) {
  const code = stripTypeScriptTypes(readFileSync(join(source, file), "utf8"))
    .replace(/(from\s+|import\()"(\.\/[^"]+)\.ts"/g, '$1"$2.js"');
  const target = join(dist, file.replace(/\.ts$/, ".js"));
  writeFileSync(target, code);
  if (code.startsWith("#!")) chmodSync(target, 0o755);
}
console.log(`built ${readdirSync(dist).length} files in dist/`);
