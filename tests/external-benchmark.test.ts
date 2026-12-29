import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK = join(ROOT, "examples", "external-benchmark-check.ts");
// 门禁内路径都相对 ROOT（脚本所在目录的上一级），测试注入需整体复制到临时仓库结构
function sandbox(): string {
  const base = mkdtempSync(join(tmpdir(), "extbench-"));
  mkdirSync(join(base, "examples"));
  mkdirSync(join(base, "data/bench/external"), { recursive: true });
  copyFileSync(CHECK, join(base, "examples", "external-benchmark-check.ts"));
  return base;
}
function runIn(base: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(base, "examples/external-benchmark-check.ts")], { encoding: "utf8" });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}
const RESULT_SRC = join(ROOT, "data/bench/external/tb21-full-results.jsonl");
const ATTR_SRC = join(ROOT, "data/bench/external/tb21-error-attribution.json");

test("external:benchmark 真实数据通过", () => {
  const base = sandbox();
  copyFileSync(RESULT_SRC, join(base, "data/bench/external/tb21-full-results.jsonl"));
  copyFileSync(ATTR_SRC, join(base, "data/bench/external/tb21-error-attribution.json"));
  const r = runIn(base);
  assert.equal(r.status, 0, r.out);
  // 常驻评测会持续追加 trial，prepare-fail 计数从结果文件动态算，避免硬编码随数据漂移
  const rows = readFileSync(RESULT_SRC, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const prepareFail = rows.filter((x) => x.status === "error" && x.err === "prepare-fail").length;
  assert.match(r.out, new RegExp(`prepare-fail=${prepareFail}`));
});

test("改坏必红：缺 error 归因报告被拦截", () => {
  const base = sandbox();
  copyFileSync(RESULT_SRC, join(base, "data/bench/external/tb21-full-results.jsonl"));
  const r = runIn(base);
  assert.equal(r.status, 1);
  assert.match(r.out, /缺 error 归因报告/);
});

test("改坏必红：归因报告 statusCounts 伪造被拦截", () => {
  const base = sandbox();
  copyFileSync(RESULT_SRC, join(base, "data/bench/external/tb21-full-results.jsonl"));
  const a = JSON.parse(readFileSync(ATTR_SRC, "utf8"));
  a.statusCounts.ok = 999;
  writeFileSync(join(base, "data/bench/external/tb21-error-attribution.json"), JSON.stringify(a));
  const r = runIn(base);
  assert.equal(r.status, 1);
  assert.match(r.out, /statusCounts 与实测不符/);
});

test("改坏必红：ok 记录 reward 非法（error 冒充样本）被拦截", () => {
  const base = sandbox();
  const lines = readFileSync(RESULT_SRC, "utf8").split("\n").filter(Boolean);
  const bad = JSON.parse(lines[0]); bad.reward = 0.5;
  writeFileSync(join(base, "data/bench/external/tb21-full-results.jsonl"), [JSON.stringify(bad), ...lines.slice(1)].join("\n"));
  copyFileSync(ATTR_SRC, join(base, "data/bench/external/tb21-error-attribution.json"));
  const r = runIn(base);
  assert.equal(r.status, 1);
  assert.match(r.out, /reward 非法/);
});
