import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK = join(ROOT, "examples", "ledger-freshness-check.ts");
const RUNNER = ["--experimental-strip-types", "--no-warnings", CHECK];
const run = (version?: string): { status: number | null; out: string } => {
  const env = version ? { ...process.env, LEDGER_FRESHNESS_VERSION: version } : process.env;
  const r = spawnSync(process.execPath, RUNNER, { encoding: "utf8", env });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

test("账本新鲜度：当前版本两本账本均已记账", () => {
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ledger:freshness ok/);
});

test("改坏必红：版本无 journal 记账 → 拦截迭代闭环被绕过", () => {
  const r = run("9.9.9");
  assert.equal(r.status, 1);
  assert.match(r.out, /无版本 9\.9\.9 的记账/);
});

test("改坏必红：提示指向 auto:done/evolve:tick（机制名可追溯）", () => {
  const r = run("9.9.9");
  assert.match(r.out, /auto:done\/evolve:tick/);
});
