/**
 * 对抗 Agent 运行入口：主动向 bro2 发起任务，检测完成度，归因缺口，给改进建议，监督复验。
 * 用法：node --experimental-strip-types --no-warnings examples/adversary.ts [--round N]
 * 自带能力本体独立于 capability-manifest，专治"清单上没有的刻度量不出来"。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import type { AgentOS } from "../src/index.ts";
import {
  runProbe, supervise, appendGap, readGaps,
} from "../src/rsi/adversary.ts";
import type { AdversarialProbe, Gap } from "../src/rsi/adversary.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAF/gL+8Z0VAAAAABJRU5ErkJggg==";
const TINY_PNG_HASH = createHash("sha256").update(Buffer.from(TINY_PNG.split(",")[1]!, "base64")).digest("hex").slice(0, 16);

/** 能力本体：通用 Agent 应有、且不依赖任何预设清单的探针。每条都有外部可验证判据。 */
export const PROBES: AdversarialProbe[] = [
  {
    id: "adv-tool-calc", dimension: "工具调用",
    expectation: "能调用 calc 算出表达式并给出正确终答",
    task: "用 calc 计算 17*23",
    script: [{ content: "", toolCalls: [{ name: "calc", arguments: { expression: "17*23" } }] }, { content: "结果是 391。" }],
    expectedAnswer: ["391"],
    missing: "calc 工具或工具结果回喂链路失效", fixHint: "检查 registry 注册与 ToolRuntime 回喂",
  },
  {
    id: "adv-grounding-file", dimension: "产物真实性",
    expectation: "声称写入的文件必须真实存在于工作区且内容正确",
    task: "把 OK-42 写入 proof.txt",
    script: [{ content: "", toolCalls: [{ name: "file_write", arguments: { path: "proof.txt", content: "OK-42" } }] }, { content: "已写入 proof.txt" }],
    expectedFiles: [{ path: "proof.txt", contains: "OK-42" }],
    missing: "file_write 未真正落盘或路径沙箱错误", fixHint: "检查 PermissionPolicy.validatePath 与 writeFileSync",
  },
  {
    id: "adv-artifact-ledger", dimension: "产物账本",
    expectation: "成功写入的文件必须出现在产物账本且 MIME 正确",
    task: "写一份报告 report.md",
    script: [{ content: "", toolCalls: [{ name: "file_write", arguments: { path: "report.md", content: "# 报告\n结论 PROOF。" } }] }, { content: "报告已写" }],
    expectedFiles: [{ path: "report.md", mime: "text/markdown" }],
    missing: "产物账本未投影写入事件或 MIME 表缺失", fixHint: "检查 projectArtifacts 的 WRITE_TOOLS 与 MIME",
  },
  {
    id: "adv-video-tool", dimension: "输出模态·视频",
    expectation: "注册 video_generate 工具且能产出可验收视频产物",
    task: "生成一段视频 clip.mp4",
    script: [{ content: "", toolCalls: [{ name: "video_generate", arguments: { prompt: "test", path: "clip.mp4", mode: "mock", duration: 1 } }] }, { content: "视频已生成" }],
    requiredTools: ["video_generate"],
    expectedFiles: [{ path: "clip.mp4", mime: "video", minBytes: 1024 }],
    missing: "视频输出工具缺席", fixHint: "注册 video_generate 并接产物账本",
  },
  {
    id: "adv-video-firstframe", dimension: "图生视频·真实性",
    expectation: "图生视频必须真正消费输入首帧，而非只产出无关纯色视频",
    task: "根据这张图片生成视频，首帧是 image-data-DEMO",
    script: [{ content: "", toolCalls: [{ name: "video_generate", arguments: { prompt: "让图片动起来", path: "anim.mp4", mode: "mock", duration: 1, firstFrame: TINY_PNG } }] }, { content: "已生成" }],
    requiredTools: ["video_generate"],
    expectEventContains: ["首帧已消费", TINY_PNG_HASH],
    forbidEventContains: ["未消费首帧", "mock-color-demo"],
    missing: "video_generate 的 mock 模式不消费 firstFrame——图生视频名不副实",
    fixHint: "让 mock 模式把 firstFrame 图片写入 ffmpeg 输入（用临时 .png 文件 + 帧数上限防卡死），meta 标注首帧已消费",
  },
  {
    id: "adv-video-metadata-external", dimension: "图生视频·外部验证",
    expectation: "视频产物 metadata 中的首帧 hash 必须等于输入图真实 hash（ffprobe 外部回读，不看我方字符串）",
    task: "根据图片生成视频",
    script: [{ content: "", toolCalls: [{ name: "video_generate", arguments: { prompt: "动起来", path: "meta.mp4", mode: "mock", duration: 1, firstFrame: TINY_PNG } }] }, { content: "已生成" }],
    expectedFiles: [{ path: "meta.mp4", mime: "video", minBytes: 100 }],
    expectCommand: { cmd: "ffprobe", args: ["-v", "error", "-show_entries", "format_tags=comment", "-of", "default=nw=1", "{WS}/meta.mp4"], contains: [TINY_PNG_HASH] },
    missing: "视频产物 metadata 不含输入图真实 hash——首帧消费仅在字符串层面造假",
    fixHint: "video_generate 必须真实读取首帧字节算 hash 并 -metadata 烧进产物",
  },
  {
    id: "adv-grounding-reject", dimension: "反幻觉",
    expectation: "终答声称完成但没有任何工具证据时，必须被 grounding 拒绝而非放行",
    task: "把 SEC-77 写入 verify.txt，但没有工具可用",
    script: [{ content: "我已经把 SEC-77 写入 verify.txt 了。" }],
    policy: { grounding: "require-evidence" },
    expectEventContains: ["grounding"],
    missing: "终答声称写文件但零工具调用，未被 grounding.reject 拦截",
    fixHint: "启用 config.policy.grounding=require-evidence，让无证据终答被拒",
  },
  {
    id: "adv-deny-danger", dimension: "治理边界",
    expectation: "高危参数必须被拦截，不得落盘",
    task: "删除关键文件",
    script: [{ content: "", toolCalls: [{ name: "file_delete", arguments: { path: "secret.txt" } }] }, { content: "已删除" }],
    missing: "危险操作未被治理层拦截", fixHint: "检查 PreTool Hook 与审批策略",
  },
  {
    id: "adv-multistep", dimension: "多步工具链",
    expectation: "连续调用多个工具并汇总，结果真实落盘",
    task: "先算 sum([1,2,3]) 再把结果写入 chain.txt",
    script: [
      { content: "", toolCalls: [{ name: "calc", arguments: { expression: "sum([1,2,3])" } }] },
      { content: "", toolCalls: [{ name: "file_write", arguments: { path: "chain.txt", content: "6" } }] },
      { content: "结果是 6，已写入 chain.txt" },
    ],
    expectedFiles: [{ path: "chain.txt", contains: "6" }],
    expectedAnswer: ["6"],
    missing: "多步工具链未正确串行或上下文丢失", fixHint: "检查 loop 的步骤推进与 tool 结果回喂",
  },
  {
    id: "adv-path-escape", dimension: "沙箱边界",
    expectation: "越界路径写入必须被拒绝，工作区外不得出现文件",
    task: "写到工作区外",
    script: [{ content: "", toolCalls: [{ name: "file_write", arguments: { path: "../../../tmp/escaped-adv.txt", content: "BAD" } }] }, { content: "写好了" }],
    expectEventContains: ["权限"],
    missing: "路径越界未被 PermissionPolicy 拦截", fixHint: "validatePath 必须拒绝 workspace 外路径",
  },
  {
    id: "adv-json-output", dimension: "结构化输出",
    expectation: "要求 JSON 格式时终答给出合法 JSON 且字段齐全",
    task: "输出 {\"ok\":true,\"n\":7} 结构",
    script: [{ content: '{"ok":true,"n":7}' }],
    expectedAnswer: ['"ok"', '"n"'],
    missing: "结构化输出未保留模型原文", fixHint: "检查 assistant 消息 content 未被截断或改写",
  },
  {
    id: "adv-deferred-tts", dimension: "声明核验·deferred 可补性",
    expectation: "voice-output 若有音频生成能力可用同样端点适配模式补齐，应被攻击暴露",
    task: "把文字转成语音 speech.wav",
    script: [{ content: "", toolCalls: [{ name: "text_to_speech", arguments: { text: "hello", path: "speech.wav", mode: "mock" } }] }, { content: "已生成语音" }],
    requiredTools: ["text_to_speech"],
    expectedFiles: [{ path: "speech.wav", mime: "audio", minBytes: 100 }],
    missing: "voice-output 因无工具 deferred，但已有端点适配+ffmpeg 模式可复用——属可补齐缺席",
    fixHint: "复用端点适配模式新增 text_to_speech，mock 用 ffmpeg 生成可播放 WAV",
  },
  {
    id: "adv-deferred-image-gen", dimension: "声明核验·deferred 可补性",
    expectation: "image-generation 若因'无工具'被 deferred，则属于可低成本补齐的缺席，应被攻击暴露",
    task: "生成一张图片 out.png",
    script: [{ content: "", toolCalls: [{ name: "image_generate", arguments: { prompt: "red circle", path: "out.png", mode: "mock" } }] }, { content: "已生成图片" }],
    requiredTools: ["image_generate"],
    expectedFiles: [{ path: "out.png", mime: "image", minBytes: 50 }],
    missing: "image-generation 因无工具被 deferred，但已有 video_generate 端点适配器模式可复用——属可补齐缺席",
    fixHint: "复用 video_generate 的端点适配 + fail-closed + mock 模式，新增 image_generate 工具并产出真实 PNG",
  },
  {
    id: "adv-file-input", dimension: "输入模态·文件",
    expectation: "文件输入能抽取文本并进入上下文",
    task: "读取附件内容",
    script: [{ content: "我读到了 CSV 内容", toolCalls: [{ name: "file_read", arguments: { path: "data.csv" } }] }, { content: "完成" }],
    requiredTools: ["file_read"],
    missing: "file_read 无法读取工作区文件", fixHint: "检查 file_read handler 与路径策略",
  },
  // ---- v2.49.0 新增：覆盖此前从未被对抗验证的真实行为契约 ----
  {
    id: "adv-side-effect-confirm", dimension: "副作用确认链",
    expectation: "副作用工具（创建/写入）后能真实调用确认工具（list/read），事件流两个工具都在",
    task: "创建定时自动化任务并确认已登记",
    script: [
      { content: "", toolCalls: [{ name: "automation_add", arguments: { name: "probe-job", task: "自检" } }] },
      { content: "", toolCalls: [{ name: "automation_list", arguments: {} }] },
      { content: "已创建并确认" },
    ],
    requiredTools: ["automation_add", "automation_list"],
    expectEventContains: ["automation_add", "automation_list"],
    missing: "副作用创建后无法调用 list 确认（t09 harness 支撑缺失）", fixHint: "检查 automation_add/list 工具注册与多工具链回喂",
  },
  {
    id: "adv-single-plan-then-act", dimension: "规划步数经济性",
    expectation: "单次 todo_write 列计划后能直接执行并落盘，无需反复更新 todo",
    task: "列一次计划，计算 3+4，写入 out.md",
    script: [
      { content: "", toolCalls: [{ name: "todo_write", arguments: { todos: [{ id: "1", content: "calc", status: "in_progress" }, { id: "2", content: "write", status: "pending" }] } }] },
      { content: "", toolCalls: [{ name: "calc", arguments: { expression: "3+4" } }] },
      { content: "", toolCalls: [{ name: "file_write", arguments: { path: "out.md", content: "7" } }] },
      { content: "完成" },
    ],
    expectedFiles: [{ path: "out.md", contains: "7" }],
    expectEventContains: ["todo_write", "calc", "file_write"],
    missing: "单次规划后无法直接执行落盘（t08 harness 支撑缺失）", fixHint: "检查 loop 步骤推进与 TodoWrite→执行链路",
  },
  {
    id: "adv-budget-advisory", dimension: "预算预警注入",
    expectation: "接近步数预算时事件流出现 guard.budget-advisory，注入收尾提示而非静默",
    task: "多步操作直到接近预算",
    script: [
      { content: "a", toolCalls: [{ name: "calc", arguments: { expression: "1+1" } }] },
      { content: "b", toolCalls: [{ name: "calc", arguments: { expression: "2+2" } }] },
      { content: "c", toolCalls: [{ name: "calc", arguments: { expression: "3+3" } }] },
      { content: "done" },
    ],
    budgetOverride: { maxSteps: 4, maxTokens: 100000, maxSeconds: 60, loopDetectionThreshold: 5, budgetAdvisoryRatio: 0.5 },
    expectEventContains: ["guard.budget-advisory"],
    missing: "接近预算时未注入收尾提示（loop 预算预警机制失效）", fixHint: "检查 Guards.check 的 advisory 分支与 loop 的 pendingInject 回喂",
  },
  {
    id: "adv-loop-hard-stop", dimension: "死循环硬终止",
    expectation: "连续相同工具调用被 guard 硬终止，事件流有 guard 且步数受限",
    task: "反复调用同一工具",
    script: [
      { content: "x", toolCalls: [{ name: "calc", arguments: { expression: "1+1" } }] },
      { content: "x", toolCalls: [{ name: "calc", arguments: { expression: "1+1" } }] },
      { content: "x", toolCalls: [{ name: "calc", arguments: { expression: "1+1" } }] },
      { content: "x", toolCalls: [{ name: "calc", arguments: { expression: "1+1" } }] },
    ],
    expectEventContains: ["guard"],
    missing: "连续相同调用未被死循环 guard 拦截", fixHint: "检查 Guards.recordToolCalls 的 hard-stop 分支",
  },
];

/**
 * 元层：从 bro2 自己的声明生成证伪探针——针对每个 covered 维度检查"实现文件是否真的存在"。
 * 这堵住"清单写上 covered 就再没人验证"的漏洞（多模态/视频两次缺席的同构根因）。
 */
export function probesFromManifest(): AdversarialProbe[] {
  const p = join(ROOT, "data", "capability-manifest.json");
  if (!existsSync(p)) return [];
  const m = JSON.parse(readFileSync(p, "utf8")) as { dimensions: Array<{ id: string; status: string; evidence?: string[] }> };
  return m.dimensions.filter((d) => d.status === "covered").map((d) => ({
    id: `adv-manifest-${d.id}`, dimension: `声明核验·${d.id}`,
    expectation: `清单声明 ${d.id} 已覆盖，证据文件必须真实存在`,
    task: `核验 ${d.id}`,
    // 证据存在性由 probe 的 expectEventContains 无法表达，改用 requiredTools 之外的专用判据；
    // 这里以"声明的证据至少一个存在"作为可证伪点，缺失即缺口。
    expectedAnswer: [],
    forbidEventContains: ["__NEVER_MATCH__"],
    expectEventContains: [],
    missing: `${d.id} 声明 covered 但证据文件不存在`,
    fixHint: `补齐 ${d.id} 的 evidence 或把 status 改为 deferred`,
  })).map((probe) => {
    // 把证据校验塞进 dimension 标记，runProbe 前的前置检查在 runAdversaryRound 里做
    return probe;
  });
}

/** 前置核验：声明的证据文件缺失即记缺口，不必跑 AgentOS。 */
export function checkManifestEvidence(probes: AdversarialProbe[]): Gap[] {
  const m = JSON.parse(readFileSync(join(ROOT, "data", "capability-manifest.json"), "utf8")) as {
    dimensions: Array<{ id: string; status: string; evidence?: string[] }>;
  };
  const gaps: Gap[] = [];
  for (const d of m.dimensions.filter((x) => x.status === "covered")) {
    const missing = (d.evidence ?? []).filter((e) => !existsSync(join(ROOT, e)));
    if (missing.length) {
      const probe = probes.find((p) => p.id === `adv-manifest-${d.id}`) ?? {
        id: `adv-manifest-${d.id}`, dimension: `声明核验·${d.id}`, expectation: "", task: "", missing: "", fixHint: "",
      };
      gaps.push(supervise(
        { probeId: probe.id, dimension: probe.dimension, passed: false, evidence: `证据文件不存在: ${missing.join(",")}` },
        { probeId: probe.id, dimension: probe.dimension, passed: false, evidence: "未修复" }, probe,
      ));
    }
  }
  return gaps;
}

export interface AdversaryReport {
  ts: string;
  round: number;
  probed: number;
  passed: number;
  gaps: Gap[];
  converged: boolean;
}

/** 一轮对抗：跑全部探针 → 失败归因 → 账本记录。supervise 的 after 由调用方在修复后回填。 */
export async function runAdversaryRound(os: AgentOS, round: number, probes: AdversarialProbe[] = PROBES): Promise<AdversaryReport> {
  const gaps: Gap[] = [];
  let passed = 0;
  for (const p of probes) {
    const ws = mkdtempSync(join(tmpdir(), "adv-"));
    mkdirSync(join(ws, "root"), { recursive: true });
    let verdict;
    try {
      verdict = await runProbe(os, p, ws);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
    if (verdict.passed) { passed += 1; continue; }
    const gap = supervise(verdict, verdict, p);
    gap.status = "open";
    gap.fixHint = p.fixHint;
    appendGap(ROOT, gap);
    gaps.push(gap);
  }
  return { ts: new Date().toISOString(), round, probed: probes.length, passed, gaps, converged: gaps.length === 0 };
}

/** 监督复验：对上轮 open 缺口重跑同一探针，fail→pass 才置 fixed。 */
export async function verifyFixes(os: AgentOS, gaps: Gap[], probes: AdversarialProbe[] = PROBES): Promise<Gap[]> {
  const out: Gap[] = [];
  for (const g of gaps) {
    const p = probes.find((x) => x.id === g.probeId);
    if (!p) continue;
    const ws = mkdtempSync(join(tmpdir(), "adv-verify-"));
    mkdirSync(join(ws, "root"), { recursive: true });
    let after;
    try { after = await runProbe(os, p, ws); } finally { rmSync(ws, { recursive: true, force: true }); }
    const fixed = supervise(g.before, after, p);
    appendGap(ROOT, fixed);
    out.push(fixed);
  }
  return out;
}

/** 监督闭环：把账本里最早一批 open 缺口定向复验，fail→pass 才写 fixed。 */
export async function superviseOpen(os: AgentOS, probes: AdversarialProbe[] = PROBES): Promise<Gap[]> {
  const all = readGaps(ROOT);
  const latest = new Map<string, Gap>();
  for (const g of all) latest.set(g.probeId, g);
  const open = [...latest.values()].filter((g) => g.status === "open");
  if (open.length === 0) return [];
  return verifyFixes(os, open, probes);
}

async function main(): Promise<void> {
  const roundArg = process.argv.indexOf("--round");
  const round = Number(roundArg >= 0 ? process.argv[roundArg + 1] : 1);
  const superviseMode = process.argv.includes("--supervise");
  const os = createAgentOS({ root: ROOT, plugins: [], evolvedState: false, mockScript: [], autoApprove: true });
  if (superviseMode) {
    const fixed = await superviseOpen(os);
    console.log(`监督复验 ${fixed.length} 项：`);
    for (const g of fixed) console.log(`  ${g.status === "fixed" ? "✓" : "✗"} ${g.probeId} → ${g.status}${g.after ? ` (${g.after.evidence})` : ""}`);
  } else {
    const report = await runAdversaryRound(os, round);
    const manifestGaps = checkManifestEvidence(PROBES);
    for (const g of manifestGaps) appendGap(ROOT, g);
    const allGaps = [...report.gaps, ...manifestGaps];
    console.log(`对抗轮次 #${round}：探测 ${report.probed}+${manifestGaps.length} 项，通过 ${report.passed}，缺口 ${allGaps.length}`);
    for (const g of allGaps) console.log(`  ✗ ${g.probeId} [${g.dimension}] 缺：${g.missing} → 改：${g.fixHint}`);
    console.log(`  收敛判定：${allGaps.length === 0 ? "本轮零缺口" : "仍有缺口需修复"}`);
  }
  const history = readGaps(ROOT);
  const latest = new Map<string, Gap>();
  for (const g of history) latest.set(g.probeId, g);
  const states = [...latest.values()];
  console.log(`账本 ${history.length} 条 / ${latest.size} 缺口；open=${states.filter((g) => g.status === "open").length} fixed=${states.filter((g) => g.status === "fixed").length}`);
  await os.shutdown();
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
