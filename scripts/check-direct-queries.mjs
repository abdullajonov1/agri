#!/usr/bin/env node
/**
 * Ratchet for the "one shared store per data source" rule. Counts, per source
 * file, direct calls to `.queryFeatures(`, `.queryFeatureCount(`,
 * `.queryExtent(`, `.queryObjectIds(` and `esriRequest(` outside the shared
 * layer (src/data/agri-query-gateway.ts, src/data/agri-stats-store.ts,
 * src/data/agri-table-facts.ts, src/shared/**) and compares them with
 * scripts/direct-query-baseline.json. A file may never exceed its baseline and
 * a file missing from the baseline may have none.
 * Usage: node scripts/check-direct-queries.mjs [dir] [--baseline=file] [--write-baseline]
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const widgetRoot = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === name || a.startsWith(`${name}=`));
const srcDir = args.find((a) => !a.startsWith("--")) || join(widgetRoot, "src");
const baselineArg = flag("--baseline");
const baselinePath = baselineArg
  ? baselineArg.slice("--baseline=".length)
  : join(widgetRoot, "scripts", "direct-query-baseline.json");
const shouldWrite = Boolean(flag("--write-baseline"));

const SHARED_FILES = new Set([
  "data/agri-query-gateway.ts",
  "data/agri-stats-store.ts",
  "data/agri-table-facts.ts",
]);
const SHARED_DIR_PREFIX = "shared/";

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

const isSource = (f) => /\.(ts|tsx)$/.test(f) && !/\.d\.ts$/.test(f) && !/\.(test|spec)\.tsx?$/.test(f);

/** Blank out comments; strings are matched first so URLs/globs are not comments. */
const TOKEN_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
/** Blank out comments and string contents so quoted text is never counted. */
const stripNonCode = (text) =>
  text.replace(TOKEN_RE, (m) => (m[0] === "/" || /["'`]/.test(m[0]) ? m.replace(/[^\n]/g, " ") : m));

const DIRECT_QUERY_RE = /\.(?:queryFeatures|queryFeatureCount|queryExtent|queryObjectIds)\s*\(|(?<![\w.$])esriRequest\s*\(/g;

const isShared = (rel) => SHARED_FILES.has(rel) || rel.startsWith(SHARED_DIR_PREFIX);

const countDirectQueries = () => {
  const counts = {};
  for (const file of walk(srcDir).filter(isSource)) {
    const rel = relative(srcDir, file).split(sep).join("/");
    if (isShared(rel)) continue;
    const found = [...stripNonCode(readFileSync(file, "utf8")).matchAll(DIRECT_QUERY_RE)].length;
    if (found > 0) counts[`src/${rel}`] = found;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
};

const counts = countDirectQueries();

if (shouldWrite) {
  writeFileSync(baselinePath, `${JSON.stringify(counts, null, 2)}\n`);
  console.log(`Baseline written: ${Object.keys(counts).length} file(s) -> ${baselinePath}`);
  process.exit(0);
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
const violations = [];
const lowered = [];
for (const [file, count] of Object.entries(counts)) {
  const allowed = baseline[file] ?? 0;
  if (count > allowed) violations.push(`${file}: ${count} direct quer${count === 1 ? "y" : "ies"}, allowed ${allowed}`);
}
for (const [file, allowed] of Object.entries(baseline)) {
  const count = counts[file] ?? 0;
  if (count < allowed) lowered.push(`${file}: ${count} now, baseline ${allowed}`);
}

if (lowered.length) {
  console.log(`Note: lower scripts/direct-query-baseline.json (run with --write-baseline):\n${lowered.join("\n")}`);
}
if (violations.length) {
  console.error(violations.join("\n"));
  console.error(
    "\nDIRECT QUERY CHECK FAILED: panels must not query the server directly. " +
      "Use getTableStats/getTableFacts (src/data/agri-table-facts.ts) or " +
      "getGroupedStatsCached (src/data/agri-stats-store.ts) instead."
  );
  process.exit(1);
}
console.log("DIRECT QUERY CHECK PASSED");
