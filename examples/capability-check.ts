/**
 * 缺席检测门禁（capability:check）：检查「应有能力是否遗漏」，补齐 verify.ts 只查「已声明能力是否正确」的盲区。
 * 入口契约：
 *   - data/capability-manifest.json 每个维度必须有 status 与 evidence/reason
 *   - status=covered：每条 evidence 路径/目录必须存在
 *   - status=gap/deferred：必须有非空 reason 与 next（缺口被看见且有处置计划）
 *   - 多模态维度必须存在且 covered（本门禁的直接起因，防回归）
 * 用法：npm run capability:check
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// 仅测试用：允许注入临时 manifest 验证「改坏必红」；CI/正常运行不设此变量，走仓库内唯一清单
const MANIFEST = process.env.CAPABILITY_MANIFEST ?? join(ROOT, "data", "capability-manifest.json");

interface Dim {
  id: string; label: string; status: "covered" | "gap" | "deferred";
  evidence?: string[]; reason?: string; next?: string; note?: string;
}
const raw = JSON.parse(readFileSync(MANIFEST, "utf8")) as { version: number; dimensions: Dim[] };
const failures: string[] = [];
const dims = raw.dimensions ?? [];
let covered = 0, gaps = 0, deferred = 0;

const fail = (msg: string): void => { failures.push(msg); };

if (!Array.isArray(dims) || dims.length === 0) fail("manifest.dimensions 为空");

const ids = new Set<string>();
for (const d of dims) {
  if (!d.id || ids.has(d.id)) { fail(`维度 id 缺失或重复: ${d.id}`); continue; }
  ids.add(d.id);
  if (!["covered", "gap", "deferred"].includes(d.status)) { fail(`${d.id}: status 非法 (${d.status})`); continue; }
  if (!d.label) fail(`${d.id}: label 缺失`);
  if (d.status === "covered") {
    covered++;
    if (!Array.isArray(d.evidence) || d.evidence.length === 0) fail(`${d.id}: covered 必须有 evidence`);
    else for (const p of d.evidence) if (!existsSync(join(ROOT, p))) fail(`${d.id}: evidence 不存在 ${p}`);
  } else if (d.status === "gap") {
    gaps++;
    if (!d.reason) fail(`${d.id}: gap 必须写 reason（缺口要被看见）`);
    if (!d.next) fail(`${d.id}: gap 必须写 next（缺口要有处置）`);
  } else {
    deferred++;
    if (!d.reason) fail(`${d.id}: deferred 必须写 reason`);
  }
}

// 多模态是这次遗漏的直接起因：必须盘点且必须 covered，防回归
const mm = dims.find((d) => d.id === "multimodal-input");
if (!mm) fail("缺少 multimodal-input 维度——缺席检测本身失明了");
else if (mm.status !== "covered") fail(`multimodal-input 状态为 ${mm.status}，应 covered`);

// 盘点必须真实覆盖多模态三处实现，不能只挂个 label
if (mm && mm.status === "covered") {
  for (const p of ["src/kernel/events.ts", "src/models/openai-compat.ts"]) {
    if (!existsSync(join(ROOT, p))) fail(`multimodal-input: 实现文件不存在 ${p}`);
  }
  const ev = readFileSync(join(ROOT, "src/kernel/events.ts"), "utf8");
  if (!ev.includes("normalizeImages")) fail("multimodal-input: events.ts 缺 normalizeImages 实现");
}

console.log(`缺席检测：${dims.length} 维度 | covered=${covered} gap=${gaps} deferred=${deferred}`);
if (gaps) console.log(`已登记缺口：${dims.filter((d) => d.status === "gap").map((d) => d.id).join(", ")}（有 reason + next，非静默遗漏）`);
if (failures.length) {
  for (const f of failures) console.log(`not ok - ${f}`);
  console.log(`capability:check ${failures.length} 项失败`);
  process.exit(1);
}
console.log("capability:check ok — 应有能力已盘点，缺口均显式登记且有处置计划");
