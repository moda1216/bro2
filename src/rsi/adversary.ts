/**
 * 对抗 Agent（红队）——bro2 进化机制的"外部眼睛"。与 capability:check 只查"已声明能力是否实现"不同，
 * 它自带独立能力本体、只用外部可验证证据判据，发现尺子上没有的缺席维度。
 * 监督闭环：失败 → 缺口归因 → 改进建议 → 改后必须 fail→pass 才记 fixed，杜绝自确认。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentOS } from "../index.ts";
import { projectArtifacts } from "../kernel/trajectory.ts";

export interface AdversarialProbe {
  id: string;
  dimension: string;
  expectation: string;
  task: string;
  script?: Array<{ content?: string; toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }> }>;
  requiredTools?: string[];
  expectedFiles?: Array<{ path: string; contains?: string; mime?: string; minBytes?: number }>;
  expectedAnswer?: string[];
  /** 事件流证据断言：抓"声明有、实际没做"的假能力。 */
  expectEventContains?: string[];
  forbidEventContains?: string[];
  /** 外部命令判据：stdout 必须包含所有 given 子串（如 ffprobe 回读视频 metadata）。 */
  expectCommand?: { cmd: string; args: string[]; contains: string[] };
  /** 探测特定策略配置下的行为（如 grounding=require-evidence）。 */
  policy?: Record<string, string>;
  budgetOverride?: Record<string, number>; // 预算覆盖（预警注入/死循环硬终止探针）
  /** 缺口归因与改法：任务失败时写进账本，供进化机制消费。 */
  missing: string;
  fixHint: string;
}

export interface ProbeVerdict {
  probeId: string;
  dimension: string;
  passed: boolean;
  evidence: string;
  missing?: string;
}

export interface Gap {
  probeId: string;
  dimension: string;
  missing: string;
  fixHint: string;
  before: ProbeVerdict;
  after?: ProbeVerdict;
  status: "open" | "fixed" | "needs-work";
}

/** 只用外部可验证证据：工具注册表、真实文件字节、只增事件投影的账本、终答文本。 */
export async function runProbe(os: AgentOS, probe: AdversarialProbe, ws: string): Promise<ProbeVerdict> {
  const fail = (evidence: string): ProbeVerdict => ({ probeId: probe.id, dimension: probe.dimension, passed: false, evidence, missing: probe.missing });
  for (const t of probe.requiredTools ?? []) {
    if (!os.registry.has(t)) return fail(`工具 ${t} 未注册`);
  }
  const { MockProvider } = await import("../models/mock.ts");
  const script = probe.script ?? [{ content: "任务完成。" }];
  const provider = new MockProvider({ script: (_req, idx) => script[Math.min(idx, script.length - 1)] ?? { content: "任务完成。" } });
  // 独立实例：不污染被评测的 os，证据只来自这次真实运行。
  const { createAgentOS } = await import("../index.ts");
  const inst = createAgentOS({
    root: os.root, providerOverride: provider, autoApprove: true, plugins: [], evolvedState: false,
    config: {
      storage: { dir: join(ws, "storage") }, permission: { workspace: ws, allowedPaths: [ws] },
      ...(probe.policy ? { policy: probe.policy } : {}), ...(probe.budgetOverride ? { budget: probe.budgetOverride } : {}),
    } as never,
  });
  const root = join(ws, "root");
  mkdirSync(root, { recursive: true });
  const s = inst.createSession("standard");
  await inst.run(s.id, probe.task);
  const events = s.trajectory.events();
  const artifacts = projectArtifacts(events, ws);
  const answer = events.filter((e) => e.type === "message.assistant").map((e) => String(e.payload.content ?? "")).join("\n");
  const blob = JSON.stringify(events);
  for (const kw of probe.forbidEventContains ?? []) {
    if (blob.includes(kw)) return fail(`事件流出现禁止标记 "${kw}"——声明与实现不一致`);
  }
  for (const kw of probe.expectEventContains ?? []) {
    if (!blob.includes(kw)) return fail(`事件流缺少证据 "${kw}"`);
  }
  if (probe.expectCommand) {
    const { spawnSync } = await import("node:child_process");
    const c = probe.expectCommand;
    const r = spawnSync(c.cmd, c.args.map((a) => a.replaceAll("{WS}", ws)), { encoding: "utf8", timeout: 15_000 });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    for (const kw of c.contains) {
      if (!out.includes(kw)) return fail(`外部判据 ${c.cmd} 输出缺少 "${kw}"（实际: ${out.slice(0, 120)}）`);
    }
  }
  for (const f of probe.expectedFiles ?? []) {
    const abs = join(ws, f.path);
    if (!existsSync(abs)) return fail(`产物文件 ${f.path} 不存在（账本记录 ${artifacts.filter((a) => a.path === f.path).length} 条）`);
    if (f.minBytes && statSync(abs).size < f.minBytes) return fail(`产物 ${f.path} 过小 ${statSync(abs).size}B < ${f.minBytes}B`);
    if (f.mime && !artifacts.some((a) => a.path === f.path && a.mime.startsWith(f.mime!))) return fail(`产物 ${f.path} MIME 不是 ${f.mime}`);
    if (f.contains && !readFileSync(abs, "utf8").includes(f.contains)) return fail(`产物 ${f.path} 不含 ${f.contains}`);
  }
  for (const kw of probe.expectedAnswer ?? []) {
    if (!answer.includes(kw)) return fail(`终答缺少 "${kw}"`);
  }
  await inst.shutdown();
  return { probeId: probe.id, dimension: probe.dimension, passed: true, evidence: "工具/产物/账本/终答全部命中" };
}

/** 监督验证：改后必须 fail→pass，否则保持 open；这是对抗闭环不可跳过的闸门。 */
export function supervise(before: ProbeVerdict, after: ProbeVerdict, probe: AdversarialProbe): Gap {
  const fixed = !before.passed && after.passed;
  return {
    probeId: probe.id, dimension: probe.dimension, missing: probe.missing, fixHint: probe.fixHint,
    before, after, status: fixed ? "fixed" : after.passed && before.passed ? "fixed" : "needs-work",
  };
}

export function adversaryLedgerPath(root: string): string {
  return join(root, "data", "plan", "adversary.jsonl");
}

export function appendGap(root: string, gap: Gap): void {
  const p = adversaryLedgerPath(root);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, `${JSON.stringify({ ts: new Date().toISOString(), ...gap })}\n`);
}

export function readGaps(root: string): Gap[] {
  const p = adversaryLedgerPath(root);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Gap);
}
