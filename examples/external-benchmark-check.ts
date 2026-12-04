/**
 * 外部基准可测性门禁（external:benchmark）：让「能力未测出」成为可管理状态，而不是一句 not-achieved 挂在那里。
 * ----------------------------------------------------------
 * 起因：tb21-full-results.jsonl 359 行里 status=ok 仅 25、error 334（93%）。
 * 此前只说「25/267 功效不足」，但没说清 334 个 error 是什么——本门禁把 error 归因分层，
 * 并断言「有效样本数 / error 归因覆盖率」可见，不把 error 冒充能力结论。
 *
 * 判据（确定性、离线可复算、可证伪）：
 *   1. 结果文件存在且每行可解析
 *   2. 每条记录 status 只能 ok/error，且 ok 必须带 reward∈{0,1}
 *   3. 每条 error 必须有 err 字段，且能归入已知类别（prepare-fail / provider-error / timeout / ...）
 *   4. 归因报告 data/bench/external/tb21-error-attribution.json 存在、generatedFrom 指向本结果文件、
 *      statusCounts 与实测一致（报告不能伪造）
 *   5. 不写 external-results.json、不改 L4/verdict（本门禁只管测量状态可见）
 * 用法：npm run external:benchmark
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RESULT = join(ROOT, "data/bench/external/tb21-full-results.jsonl");
const ATTR = join(ROOT, "data/bench/external/tb21-error-attribution.json");
const failures: string[] = [];
const fail = (m: string): void => { failures.push(m); };

interface Rec { status?: string; reward?: number; err?: string; task?: string }
let rows: Rec[] = [];
if (!existsSync(RESULT)) fail("结果文件不存在 tb21-full-results.jsonl");
else {
  const lines = readFileSync(RESULT, "utf8").split("\n").filter(Boolean);
  lines.forEach((l, i) => {
    try { rows.push(JSON.parse(l) as Rec); }
    catch { fail(`第 ${i + 1} 行不可解析`); }
  });
}

const ok = rows.filter((r) => r.status === "ok");
const errs = rows.filter((r) => r.status === "error");
const other = rows.filter((r) => r.status !== "ok" && r.status !== "error");
if (other.length) fail(`${other.length} 条 status 非法（只能 ok/error）`);
for (const r of ok) if (r.reward !== 0 && r.reward !== 1) fail(`ok 记录 reward 非法: ${r.reward}`);
for (const r of errs) if (!r.err) fail("存在无 err 字段的 error 记录（无法归因）");

const passed = ok.filter((r) => r.reward === 1).length;
const known = new Set(["prepare-fail", "provider-error", "timeout", "verifier-fail", "cancelled"]);
const unknown = errs.filter((r) => !known.has(r.err ?? ""));
if (unknown.length) fail(`${unknown.length} 条 error 无法归入已知类别`);

// 归因报告必须与实测一致，防止手写一份漂亮报告骗门禁
if (!existsSync(ATTR)) fail("缺 error 归因报告 tb21-error-attribution.json");
else {
  try {
    const a = JSON.parse(readFileSync(ATTR, "utf8")) as {
      generatedFrom?: string; statusCounts?: Record<string, number>;
      errCounts?: Record<string, number>; okPassed?: number; verdict?: string;
    };
    if (a.generatedFrom !== "data/bench/external/tb21-full-results.jsonl") fail("归因报告 generatedFrom 不指向结果文件");
    if (a.statusCounts?.ok !== ok.length || a.statusCounts?.error !== errs.length)
      fail(`归因报告 statusCounts 与实测不符: 报告 ok=${a.statusCounts?.ok} error=${a.statusCounts?.error} 实测 ok=${ok.length} error=${errs.length}`);
    if (a.okPassed !== passed) fail(`归因报告 okPassed=${a.okPassed} 与实测 ${passed} 不符`);
    if (a.verdict?.includes("not-proven") !== true) fail("归因报告必须保留 verdict=not-proven 诚实边界");
  } catch { fail("归因报告 JSON 不可解析"); }
}

console.log(`外部基准可测性：总 ${rows.length} | ok=${ok.length} (通过 ${passed}) | error=${errs.length} | 未知错误类=${unknown.length}`);
console.log("error 归因：" + Object.entries(errs.reduce<Record<string, number>>((acc, r) => { const k = r.err ?? "?"; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {})).map(([k, v]) => `${k}=${v}`).join(" "));
if (failures.length) {
  for (const f of failures) console.log(`not ok - ${f}`);
  console.log(`external:benchmark ${failures.length} 项失败`);
  process.exit(1);
}
console.log("external:benchmark ok — 有效样本与 error 归因均可见，能力未测出被显式管理（verdict 不变）");
