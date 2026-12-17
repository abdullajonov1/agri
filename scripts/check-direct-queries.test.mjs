import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-direct-queries.mjs");

const setup = (files, baseline) => {
  const root = mkdtempSync(join(tmpdir(), "direct-queries-"));
  const src = join(root, "src");
  for (const [rel, text] of Object.entries(files)) {
    const full = join(src, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  const baselineFile = join(root, "baseline.json");
  writeFileSync(baselineFile, JSON.stringify(baseline));
  return { root, src, baselineFile };
};

const run = ({ src, baselineFile }) =>
  spawnSync(process.execPath, [script, src, `--baseline=${baselineFile}`], { encoding: "utf8" });

const withTemp = (files, baseline, check) => {
  const ctx = setup(files, baseline);
  try {
    check(run(ctx), ctx);
  } finally {
    rmSync(ctx.root, { recursive: true, force: true });
  }
};

test("fails when a new file has a direct query", () => {
  withTemp({ "panels/a.ts": "layer.queryFeatures(q);\n" }, {}, (r) => {
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /src\/panels\/a\.ts: 1 direct query, allowed 0/);
    assert.match(r.stderr, /getTableStats\/getTableFacts/);
    assert.match(r.stderr, /getGroupedStatsCached/);
  });
});

test("fails when a file exceeds its baseline", () => {
  withTemp({ "panels/a.ts": "l.queryFeatures(q);\nl.queryExtent(q);\n" }, { "src/panels/a.ts": 1 }, (r) => {
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /2 direct queries, allowed 1/);
  });
});

test("passes when counts match the baseline", () => {
  withTemp({ "panels/a.ts": "l.queryFeatures(q);\nesriRequest(url, {});\n" }, { "src/panels/a.ts": 2 }, (r) => {
    assert.strictEqual(r.status, 0);
  });
});

test("passes with a note when a file has fewer than its baseline", () => {
  withTemp({ "panels/a.ts": "l.queryObjectIds(q);\n" }, { "src/panels/a.ts": 3 }, (r) => {
    assert.strictEqual(r.status, 0);
    assert.match(r.stdout, /lower/);
  });
});

test("ignores comments and strings", () => {
  const text = [
    "// l.queryFeatures(q)",
    "/* l.queryFeatureCount(q) */",
    'const a = "l.queryExtent(q)";',
    "const b = `esriRequest(url)`;",
  ].join("\n");
  withTemp({ "panels/a.ts": text }, {}, (r) => {
    assert.strictEqual(r.status, 0);
  });
});

test("ignores the shared layer and test files", () => {
  withTemp(
    {
      "data/agri-query-gateway.ts": "l.queryFeatures(q);",
      "data/agri-stats-store.ts": "l.queryFeatures(q);",
      "data/agri-table-facts.ts": "l.queryFeatureCount(q);",
      "shared/agri-http.ts": "esriRequest(u, {});",
      "panels/a.test.ts": "l.queryFeatures(q);",
    },
    {},
    (r) => {
      assert.strictEqual(r.status, 0);
    }
  );
});
