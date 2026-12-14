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
import { spawnSync } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// 证据必须是已入库文件：本地有但被 gitignore 的证据，CI 干净 checkout 必然缺失 → 门禁在本地绿、CI 红。
// 这道自证校验让「悬空证据」在本地当场暴露，不等 CI 才发现（本次 CI failure 的直接起因）。
const tracked = (p: string): boolean =>
  spawnSync("git", ["ls-files", "--error-unmatch", p], { cwd: ROOT, stdio: "ignore" }).status === 0;
// 仅测试用：允许注入临时 manifest 验证「改坏必红」；CI/正常运行不设此变量，走仓库内唯一清单
const MANIFEST = process.env.CAPABILITY_MANIFEST ?? join(ROOT, "data", "capability-manifest.json");

interface LiveEvidence {
  report: string; minOk: number; minToolCalls?: number;
  /**
   * 维度与报告的绑定（防画皮）：live-verified 必须声明该维度靠什么实跑证据成立，
   * 且报告 runs 里必须确有满足条件的通过样本。
   *  - categories：报告 runs[].category 必须覆盖这些类别
   *  - tools：报告 runs[].tools 必须出现过这些工具
   *  - requireNoTools：为 true 时只匹配零工具调用样本（text-chat 等纯对话维度用）
   *  - requirePassed：上述匹配样本中 ok=true 的数量下限（默认 1）
   * 不声明 requires 的 live-verified 一律拒绝 —— 通用 eval 报告不能给无关维度背书。
   */
  requires?: { categories?: string[]; tools?: string[]; requireNoTools?: boolean; requirePassed?: number };
}
interface Dim {
  id: string; label: string; status: "covered" | "gap" | "deferred";
  readiness?: "structural" | "live-verified";
  evidence?: string[]; reason?: string; next?: string; note?: string;
  liveEvidence?: LiveEvidence;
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
    if (!d.readiness || !["structural", "live-verified"].includes(d.readiness)) fail(`${d.id}: covered 必须声明 readiness(structural|live-verified)`);
    if (!Array.isArray(d.evidence) || d.evidence.length === 0) fail(`${d.id}: covered 必须有 evidence`);
    else for (const p of d.evidence) {
      if (!existsSync(join(ROOT, p))) fail(`${d.id}: evidence 不存在 ${p}`);
      else if (!tracked(p)) fail(`${d.id}: evidence 未入库（本地有但 CI 干净 checkout 会缺失）${p}`);
    }
    // live-verified 不能靠改标签获得：必须指向真实 live 报告，且 mode=live / strict=true / passed>=minOk
    if (d.readiness === "live-verified") {
      const le = d.liveEvidence;
      if (!le || !le.report) fail(`${d.id}: live-verified 必须有 liveEvidence.report`);
      else {
        const rp = join(ROOT, le.report);
        if (!existsSync(rp)) fail(`${d.id}: live 证据文件不存在 ${le.report}`);
        else if (!tracked(le.report)) fail(`${d.id}: live 证据未入库（CI 干净 checkout 会缺失）${le.report}`);
        else {
          try {
            const rep = JSON.parse(readFileSync(rp, "utf8")) as {
              mode?: string; strict?: boolean; summary?: { passed?: number; avgToolCalls?: number };
              runs?: Array<{ category?: string; ok?: boolean; tools?: Record<string, unknown> }>;
            };
            if (rep.mode !== "live") fail(`${d.id}: ${le.report} mode!=live（Mock 报告不能冒充实跑证据）`);
            if (rep.strict !== true) fail(`${d.id}: ${le.report} strict!=true（降级报告不能冒充实跑证据）`);
            const passed = rep.summary?.passed ?? 0;
            if (!Number.isFinite(le.minOk) || le.minOk < 1) fail(`${d.id}: liveEvidence.minOk 必须是 >=1 的数`);
            else if (passed < le.minOk) fail(`${d.id}: live 报告 passed=${passed} < minOk=${le.minOk}`);
            if (le.minToolCalls !== undefined && (rep.summary?.avgToolCalls ?? 0) < le.minToolCalls)
              fail(`${d.id}: live 报告 avgToolCalls=${rep.summary?.avgToolCalls} < minToolCalls=${le.minToolCalls}`);
            // 维度绑定：报告必须真的覆盖该维度，否则任何维度都能借同一份通用报告冒充 live-verified
            const req = le.requires;
            if (!req || ((!req.categories || req.categories.length === 0) && (!req.tools || req.tools.length === 0))) {
              fail(`${d.id}: live-verified 必须声明 liveEvidence.requires（categories/tools），`
                + `否则通用 eval 报告可给无关维度背书（画皮通道）`);
            } else {
              const runs = rep.runs ?? [];
              const needPassed = req.requirePassed ?? 1;
              const matched = runs.filter((r) => {
                const catOk = !req.categories || req.categories.length === 0
                  || (typeof r.category === "string" && req.categories.includes(r.category));
                const toolNames = Object.keys(r.tools ?? {});
                const toolOk = !req.tools || req.tools.length === 0
                  || req.tools.some((t) => toolNames.includes(t));
                const noToolOk = req.requireNoTools !== true || toolNames.length === 0;
                return catOk && toolOk && noToolOk;
              });
              const matchedPassed = matched.filter((r) => r.ok === true).length;
              if (matched.length === 0) {
                fail(`${d.id}: ${le.report} 无任何样本满足 requires`
                  + `（categories=${JSON.stringify(req.categories ?? [])} tools=${JSON.stringify(req.tools ?? [])}）`
                  + `——该报告并未实跑此维度，不能计为 live-verified`);
              } else if (matchedPassed < needPassed) {
                fail(`${d.id}: 满足 requires 的样本中仅 ${matchedPassed} 条 ok=true < requirePassed=${needPassed}`);
              }
            }
          } catch { fail(`${d.id}: live 证据 JSON 不可解析 ${le.report}`); }
        }
      }
    }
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

// 视频是 WorkBuddy 对照暴露的输出模态缺席：必须盘点，且工具/账本/MIME 三处都落地
const vg = dims.find((d) => d.id === "video-generation");
if (!vg) fail("缺少 video-generation 维度——输出模态缺席检测失明了");
else if (vg.status !== "covered") fail(`video-generation 状态为 ${vg.status}，应 covered`);
if (vg && vg.status === "covered") {
  const sys = readFileSync(join(ROOT, "src/tools/builtins/system.ts"), "utf8");
  if (!sys.includes("video_generate")) fail("video-generation: system.ts 缺 video_generate 实现");
  const traj = readFileSync(join(ROOT, "src/kernel/trajectory.ts"), "utf8");
  if (!traj.includes('"video_generate"')) fail("video-generation: 产物账本未纳入 video_generate");
  if (!traj.includes('"video/mp4"')) fail("video-generation: MIME 表缺视频类型");
}

const liveVerified = dims.filter((d) => d.status === "covered" && d.readiness === "live-verified").map((d) => d.id);
const structural = dims.filter((d) => d.status === "covered" && d.readiness === "structural").map((d) => d.id);
console.log(`缺席检测：${dims.length} 维度 | covered=${covered} gap=${gaps} deferred=${deferred}`);
console.log(`ready 分层：live-verified=${liveVerified.length} [${liveVerified.join(", ")}]`);
console.log(`           structural=${structural.length} [${structural.join(", ")}]（仅代码/文件存在，未端到端实跑）`);
if (gaps) console.log(`已登记缺口：${dims.filter((d) => d.status === "gap").map((d) => d.id).join(", ")}（有 reason + next，非静默遗漏）`);
if (failures.length) {
  for (const f of failures) console.log(`not ok - ${f}`);
  console.log(`capability:check ${failures.length} 项失败`);
  process.exit(1);
}
console.log("capability:check ok — 应有能力已盘点，缺口均显式登记且有处置计划");
