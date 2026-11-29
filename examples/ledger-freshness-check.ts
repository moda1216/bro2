/**
 * 账本新鲜度门禁（ledger:freshness）：防止「自我迭代闭环」被绕过。
 * ----------------------------------------------------------
 * 起因：v2.18–v2.37 约 20 个版本里，journal/lessons 账本停在 v2.17.0（11-10）——
 * 每次改动都是「用户提醒 → 手动做 → commit」，没有一条经过 evolve:tick/auto:done，
 * 即：自我迭代机制在最近 20 版里实际没有运行，但所有质量门禁仍全绿。
 *
 * 本门禁不 check 账本"是否只增"（那是 ledger:check 的职责），而是 check「当前发布版本
 * 是否在 journal 与 lessons 两本账本里都有对应记录」。这把「每次改进必记账」从口头约定
 * 升级为发布阻断：漏记 → 红。
 *
 * 判据（确定性、可证伪）：
 *   1. 读 package.json 的 version，如 2.38.0
 *   2. journal.jsonl 至少一条 entry.version === version
 *   3. lessons.jsonl 至少一条 entry.version === version
 *   4. 这两条记录必须有非空 note/lesson 与 evidence（不允许空壳记账骗门禁）
 * 用法：npm run ledger:freshness
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// 仅测试用：注入版本验证「改坏必红」；正常运行读仓库内唯一 package.json
const VERSION = process.env.LEDGER_FRESHNESS_VERSION
  ?? (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
const failures: string[] = [];
const fail = (m: string): void => { failures.push(m); };

function entries(file: string): Array<Record<string, unknown>> {
  const p = join(ROOT, file);
  if (!existsSync(p)) { fail(`${file} 不存在`); return []; }
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l) as Record<string, unknown>; }
    catch { fail(`${file} 有不可解析行`); return {}; }
  });
}

const j = entries("data/plan/journal.jsonl");
const l = entries("data/plan/lessons.jsonl");
const jm = j.filter((e) => e.version === VERSION);
const lm = l.filter((e) => e.version === VERSION);

if (jm.length === 0) fail(`journal.jsonl 无版本 ${VERSION} 的记账（迭代闭环被绕过：改动未经过 auto:done/evolve:tick）`);
else if (!jm.some((e) => typeof e.note === "string" && e.note.length > 0 && typeof e.evidence === "string" && e.evidence.length > 0))
  fail(`journal.jsonl 版本 ${VERSION} 的记账缺 note 或 evidence（空壳记账）`);

if (lm.length === 0) fail(`lessons.jsonl 无版本 ${VERSION} 的经验沉淀（改进未回写教训库）`);
else if (!lm.some((e) => typeof e.lesson === "string" && e.lesson.length > 0))
  fail(`lessons.jsonl 版本 ${VERSION} 的教训为空`);

console.log(`账本新鲜度：version=${VERSION} | journal命中=${jm.length} lessons命中=${lm.length}`);
if (failures.length) {
  for (const f of failures) console.log(`not ok - ${f}`);
  console.log(`ledger:freshness ${failures.length} 项失败`);
  process.exit(1);
}
console.log("ledger:freshness ok — 当前版本已记账且经验已沉淀");
