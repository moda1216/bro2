/**
 * bro2 · P0 同模型 harness 对照实验执行器（P0-a/b）
 * ---------------------------------------------------------------
 * 设计见 docs/P0-CONTROLLED-EXPERIMENT-DESIGN.md，判据见 data/bench/external/p0-experiment/protocol.json。
 * 本脚本复用 external-measure.ts 真相源，不另建基准、不改 src 默认行为。
 *
 * 身份核实（P0 流程第 0 步）：先探测 kilo 端点当前能驱动原生 tool_calls 且响应 model
 * 匹配的模型；配置里的旧 550B 若 DEGRADED 则用已验证的替代模型，通过 configOverride
 * 覆盖 model.providers.kilo.model（仅内存，不写磁盘、不改 src 默认）。
 *
 * 三个 arm：
 *   A  = bro2 完整 harness（useEvolvedState=true）
 *   B  = minimal scaffold（runMinimal，自实现最小基线，非公开 mini-swe-agent）
 *   B′ = bro2 去 RSI 消融（useEvolvedState=false）
 * 预算显式成套：maxSteps=12 / maxTokens=120000 / temperature 由 provider 决定。
 *
 * 【P0-b 相对 P0-a 的补强】
 *   - 节流/退避：trial 层全局节流（最小间隔）+ 端点错误的指数退避重试（带 jitter），
 *     扛住 kilo 免费账户硬限流 PROMOTION_MODEL_LIMIT_REACHED（provider 内置 4s 退避不够）。
 *   - 无效判定：每个 trial 分类为 valid / invalid(rate_limit|provider_error|exception|empty)，
 *     端点错误 trial 仍落盘留证，但不进 Δ 统计；arm 级 provider_error 主导则整臂无效。
 *   - 统计：k 次重复 + 配对 McNemar（精确二项）+ 配对 bootstrap 95% CI，按 protocol.json 预注册判据判定。
 *
 * 红线：只写 data/bench/external/p0-experiment/；不写 external-results.json；
 * 不改 L4 / verdict；自跑非第三方复核；遵循 protocol.json 预注册判据，不事后改判据。
 *
 * 运行：
 *   P0A_K=1 node --experimental-strip-types --no-warnings examples/p0-experiment.ts   # P0-a pilot
 *   P0_PHASE=P0-b P0A_K=5 node --experimental-strip-types --no-warnings examples/p0-experiment.ts  # P0-b 主对照
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runEval, saveReport } from "../src/observability/eval.ts";
import type { EvalTask } from "../src/observability/eval.ts";
import type { RuntimeConfig } from "../src/kernel/runtime.ts";
import { OpenAICompatProvider } from "../src/models/openai-compat.ts";
import {
  loadTasks, checkInputs, sanity, prepare, runVerifier, instructionOf,
  fingerprint, MAX_MODEL_CALLS, HONEST_LIMITATIONS,
} from "./external-measure.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXT = join(ROOT, "data", "bench", "external");
const OUTDIR = join(EXT, "p0-experiment");
const PHASE = process.env.P0_PHASE ?? "P0-a";
const DRYRUN = process.env.P0_DRYRUN === "1";
const OUT = DRYRUN
  ? join(OUTDIR, `dryrun-${PHASE}.json`)
  : PHASE === "P0-b" ? join(OUTDIR, "results-p0b.json") : join(OUTDIR, "results.json");
const PROTOCOL = join(OUTDIR, "protocol.json");
const EXTERNAL_RESULTS = join(ROOT, "data", "benchmark", "external-results.json");
const CONFIG_PATH = join(ROOT, "agentos.config.json");

const K = Math.max(1, Number(process.env.P0A_K ?? 1));
const MAX_STEPS = MAX_MODEL_CALLS;         // 12
const MAX_TOKENS = 120_000;                // 12 × 10000/步（显式成套，v2.32 校准）

// ---- 节流 / 退避参数（可用环境变量覆盖；默认保守，扛免费端点硬限流）----
// trial 层全局最小间隔：相邻两个模型调用之间至少 MIN_GAP_MS，避免瞬时并发撞限流。
const MIN_GAP_MS = Math.max(0, Number(process.env.P0_MIN_GAP_MS ?? 1500));
// 端点错误后的重试退避基数：第 n 次重试等待 base*2^(n-1) + jitter，上限 CAP_MS。
const RETRY_BASE_MS = Math.max(0, Number(process.env.P0_RETRY_BASE_MS ?? 8000));
const RETRY_CAP_MS = Math.max(RETRY_BASE_MS, Number(process.env.P0_RETRY_CAP_MS ?? 60000));
const MAX_RETRIES = Math.max(0, Number(process.env.P0_MAX_RETRIES ?? 3));
// 全局节流：记录上次模型调用结束时间，确保间隔。
let lastCallEnd = 0;
async function throttle(): Promise<void> {
  const since = Date.now() - lastCallEnd;
  if (since < MIN_GAP_MS) await new Promise((r) => setTimeout(r, MIN_GAP_MS - since));
}
function markCallEnd(): void { lastCallEnd = Date.now(); }
function jitter(): number { return Math.floor(Math.random() * 500); }

console.log(`[p0] phase=${PHASE} k=${K} minGap=${MIN_GAP_MS}ms retryBase=${RETRY_BASE_MS}ms retryCap=${RETRY_CAP_MS}ms maxRetries=${MAX_RETRIES}`);

// ---- 身份核实：探测 kilo 当前能驱动原生 tool_calls 且响应 model 匹配的模型 ----
const TOOLS = [{ type: "function", function: {
  name: "echo", description: "Echo a string back",
  parameters: { type: "object", properties: { s: { type: "string" } }, required: ["s"] },
} }];
const CANDIDATES = [
  "nvidia/nemotron-3-ultra-550b-a55b:free", // 配置现值，可能 DEGRADED
  "upstage/solar-mini-4-5-free",            // 12-20 自测唯一稳定
  "kilo-auto/free",                         // 兜底
];
const KILO_BASE = "https://api.kilo.ai/api/gateway/v1";

async function verifyIdentity(): Promise<{ chosen: string; probes: Array<Record<string, unknown>>; degraded: string[] }> {
  const probes: Array<Record<string, unknown>> = [];
  let chosen = "";
  for (const m of CANDIDATES) {
    let rec: Record<string, unknown> = { requested: m };
    try {
      const r = await fetch(`${KILO_BASE}/chat/completions`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: m,
          messages: [{ role: "user", content: 'Call the echo tool with s="probe" and nothing else.' }],
          max_tokens: 128, tools: TOOLS, tool_choice: "auto",
        }),
      });
      const txt = await r.text();
      let j: any = null; try { j = JSON.parse(txt); } catch { /* ignore */ }
      const respModel: string | null = j?.model ?? null;
      const toolCalls = j?.choices?.[0]?.message?.tool_calls?.length ?? 0;
      const matches = respModel === m;
      rec = { requested: m, http: r.status, respModel, toolCalls, matches,
        error: j?.error?.message ?? (r.status >= 400 ? txt.slice(0, 160) : null) };
      if (r.status === 200 && matches && toolCalls >= 1 && !chosen) chosen = m;
      markCallEnd();
    } catch (e) {
      rec = { requested: m, error: e instanceof Error ? e.message : String(e) };
      markCallEnd();
    }
    probes.push(rec);
  }
  if (!chosen) throw new Error("身份核实失败：无模型同时满足 http=200 + model 匹配 + 原生 tool_calls≥1，拒绝出报告（防空转仪表盘）");
  return { chosen, probes, degraded: CANDIDATES.filter((m) => m !== chosen) };
}

// 读取 config 构造 provider（内存覆盖 model，不写磁盘）
function loadProviderWithModel(providerName: string, modelOverride: string): { provider: OpenAICompatProvider; model: string; endpoint: string } {
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as {
    model: { providers: Record<string, { baseUrl: string; model: string; apiKeyOptional?: boolean; timeoutMs?: number; maxRetries?: number }> };
  };
  const p = cfg.model.providers[providerName];
  if (!p) throw new Error(`provider 未在 agentos.config.json 注册: ${providerName}`);
  const model = modelOverride || p.model;
  return {
    provider: new OpenAICompatProvider({
      name: providerName, baseUrl: p.baseUrl, model, apiKey: "",
      apiKeyOptional: p.apiKeyOptional === true, timeoutMs: p.timeoutMs, maxRetries: p.maxRetries,
    }),
    model, endpoint: p.baseUrl,
  };
}

// ---- trial 无效判定：端点错误不进 Δ 统计，但仍落盘留证 ----
type TrialClass = "valid" | "rate_limit" | "provider_error" | "exception" | "empty";
function classifyTrial(r: Record<string, unknown>): { valid: boolean; cls: TrialClass; reason: string } {
  const status = String(r.status ?? "");
  const stop = String(r.stoppedBy ?? "");
  // 只扫 error/reasons，绝不扫 verifierOutput：pytest 输出里的断言值/行号/计数含 "429" 会误判限流（P1-8）。
  const errRaw = [r.error, ...((r.reasons as string[]) ?? [])].filter(Boolean).join(" ");
  const err = errRaw.toLowerCase();
  // 429 仅由明确的 HTTP 状态字段判定；文本里只认带语义的限流关键词，不认裸 429。
  const httpStatus = Number(r.httpStatus ?? 0);
  if (httpStatus === 429 || /promotion_model_limit_reached|rate_limit_exceeded|rate.?limit|too many requests|promotion model limit/.test(err)) {
    return { valid: false, cls: "rate_limit", reason: "端点限流(429/PROMOTION_MODEL_LIMIT_REACHED)" };
  }
  if (status === "provider_error" || stop === "provider_error") {
    return { valid: false, cls: "provider_error", reason: "provider_error 导致运行提前终止" };
  }
  if (status === "error" || stop === "exception") {
    return { valid: false, cls: "exception", reason: "运行异常/模型请求失败" };
  }
  // 近乎空响应：用 steps/modelCalls 判定。不依赖 tokens——minimal arm 返回对象无 tokens 字段（恒 0），
  // 会把能力失败误判成 empty 并徒劳重试（P2-5）。
  const steps = Number(r.steps ?? 0), modelCalls = Number(r.modelCalls ?? steps);
  if (r.verifierPassed !== true && steps <= 1 && modelCalls <= 1) {
    return { valid: false, cls: "empty", reason: "近乎空响应(≤1步/≤1模型调用)且未通过 verifier" };
  }
  return { valid: true, cls: "valid", reason: "正常完成，verifier 结果可用于统计" };
}

// 带节流+退避重试的 trial 执行：端点错误重试，能力失败（verifier fail 但运行正常）不重试。
async function runTrialWithRetry(
  label: string,
  exec: () => Promise<Record<string, unknown>>,
): Promise<{ row: Record<string, unknown>; attempts: number }> {
  let last: Record<string, unknown> = {};
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    await throttle();
    const started = Date.now();
    let r: Record<string, unknown>;
    try {
      r = await exec();
    } catch (e) {
      r = { status: "exception", error: e instanceof Error ? e.message : String(e) };
    }
    markCallEnd();
    const cls = classifyTrial(r);
    // 能力性失败（运行正常但 verifier fail）是有效数据点，不重试；只有端点类错误才重试。
    const endpointProblem = cls.cls === "rate_limit" || cls.cls === "provider_error" || cls.cls === "exception" || cls.cls === "empty";
    last = { ...r, classification: cls, attempts: attempt + 1, latencyMs: Date.now() - started };
    if (!endpointProblem || attempt === MAX_RETRIES) break;
    const wait = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS) + jitter();
    console.log(`      ↻ ${label} 端点无效(${cls.cls}) → 退避 ${(wait / 1000).toFixed(1)}s 后重试 ${attempt + 2}/${MAX_RETRIES + 1}`);
    await new Promise((res) => setTimeout(res, wait));
  }
  return { row: last, attempts: Number(last.attempts ?? 1) };
}

// ---- minimal scaffold arm（复用 external-measure 的 runMinimal，但用内存覆盖的 provider）----
async function runMinimalArm(t: ReturnType<typeof loadTasks>[number], provider: OpenAICompatProvider): Promise<Record<string, unknown>> {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const tmp = mkdtempSync(join(tmpdir(), "p0-min-"));
  const ws = join(tmp, "ws");
  mkdirSync(ws);
  try {
    prepare(t, ws);
    const msgs: Array<{ role: string; content: string; toolCalls?: unknown[]; toolCallId?: string; name?: string }> = [
      { role: "system", content: "You are a terminal coding agent. Use the shell tool to complete the task in the current working directory. When finished, reply with a short final answer and no tool call." },
      { role: "user", content: instructionOf(t) },
    ];
    const tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }> = [{
      name: "shell", description: "Execute a bash command in the working directory; stdout/stderr is returned.",
      parameters: { type: "object", properties: { command: { type: "string", description: "bash command" } }, required: ["command"] },
    }];
    let modelCalls = 0, steps = 0;
    while (modelCalls < MAX_STEPS) {
      await throttle(); // 每次模型调用前节流，不只 trial 边界（P1-9）
      let resp;
      try { resp = await provider.complete({ messages: msgs as never, tools: tools as never, temperature: 0 }); }
      catch (e) { markCallEnd(); return { status: "error", error: e instanceof Error ? e.message : String(e), modelCalls, steps }; }
      markCallEnd();
      modelCalls += 1;
      if (resp.toolCalls.length === 0) break;
      (msgs as never[]).push({ role: "assistant", content: resp.content, toolCalls: resp.toolCalls } as never);
      for (const c of resp.toolCalls) {
        const cmd = String((c.arguments as Record<string, unknown>)?.command ?? "");
        // 用 coreutils timeout 包裹并在超时后 SIGKILL 整组：spawnSync 的 timeout 只杀 bash CLI，
        // 孙进程（如无界 python）会变孤儿常驻（P0-b 实测）。timeout --kill-after 兜底清理进程组。
        const r = spawnSync("timeout", ["-k", "5s", "45s", "bash", "-lc", cmd], { cwd: ws, encoding: "utf8", timeout: 52_000, maxBuffer: 256 * 1024 });
        const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error?.message ?? ""}`.slice(-6000) || "(no output)";
        (msgs as never[]).push({ role: "tool", toolCallId: c.id, name: c.name, content: out } as never);
      }
      steps += 1;
    }
    const v = runVerifier(t, ws);
    return { status: "ok", verifierPassed: v.passed, verifierExitCode: v.exitCode,
      verifierOutput: v.output.slice(-800), steps, toolCalls: steps, modelCalls };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- bro2 arm（A 完整 / B′ 去 RSI），通过 configOverride 内存覆盖 model ----
async function runBro2Arm(
  t: ReturnType<typeof loadTasks>[number], providerName: string, modelOverride: string, useEvolvedState: boolean,
): Promise<Record<string, unknown>> {
  let verifyLog: Array<{ passed: boolean; exitCode: number; output: string }> = [];
  const evalTask: EvalTask = { id: t.id, category: t.category, input: instructionOf(t) };
  const modelOverridePatch = {
    model: { providers: { [providerName]: { model: modelOverride } } },
  } as unknown as Partial<RuntimeConfig>;
  const report = await runEval({
    tasks: [evalTask], mode: "live", providerName, k: 1, root: ROOT,
    useEvolvedState,
    configOverride: { ...modelOverridePatch, budget: { maxSteps: MAX_STEPS, maxTokens: MAX_TOKENS } } as Partial<RuntimeConfig>,
    prepareWorkspace: (_task, ws) => prepare(t, ws),
    verifyWorkspace: (_task, ws) => {
      const v = runVerifier(t, ws);
      verifyLog.push(v);
      return v.passed ? [] : [`公开 verifier 未通过（exit=${v.exitCode}）：${v.output.slice(-300)}`];
    },
  });
  const run = report.runs[0];
  const v = verifyLog[0];
  return {
    status: run?.stoppedBy === "provider_error" ? "provider_error" : "ok",
    verifierPassed: v?.passed ?? false, verifierExitCode: v?.exitCode ?? -1,
    verifierOutput: (v?.output ?? "").slice(-800),
    evalOk: run?.ok ?? false, stoppedBy: run?.stoppedBy ?? "unknown",
    steps: run?.steps ?? 0, toolCalls: run?.toolCalls ?? 0, toolErrors: run?.toolErrors ?? 0,
    tokens: run?.tokens ?? 0, guards: run?.guards ?? 0, compactions: run?.compactions ?? 0,
    reasons: run?.reasons ?? [],
  };
}

// ---- 统计：配对 McNemar（精确二项）+ 配对 bootstrap 95% CI ----
function binomCoeff(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= Math.min(k, n - k); i += 1) r = (r * (n - i + 1)) / i;
  return r;
}
function mcnemarExactP(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) tail += binomCoeff(n, i);
  return Math.min(1, 2 * tail / 2 ** n);
}
function pairedBootstrapCI(deltas: number[], iterations = 10000): { lo: number; hi: number } {
  if (deltas.length === 0) return { lo: 0, hi: 0 };
  const n = deltas.length;
  const means: number[] = [];
  for (let it = 0; it < iterations; it += 1) {
    let s = 0;
    for (let j = 0; j < n; j += 1) s += deltas[Math.floor(Math.random() * n)]!;
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  return { lo: +means[Math.floor(iterations * 0.025)]!.toFixed(4), hi: +means[Math.floor(iterations * 0.975)]!.toFixed(4) };
}
// 配对单位 (taskId, repeat)：仅两臂都 valid 的配对进入统计。
function pairedStats(trials: Array<Record<string, unknown>>, armX: string, armY: string) {
  const map = new Map<string, { x?: Record<string, unknown>; y?: Record<string, unknown> }>();
  for (const t of trials) {
    if (t.arm !== armX && t.arm !== armY) continue;
    const key = `${String(t.taskId)}#${String(t.repeat)}`;
    const e = map.get(key) ?? {};
    const cls = t.classification as { valid: boolean } | undefined;
    if (!cls?.valid) { map.set(key, e); continue; }
    if (t.arm === armX) e.x = t; else e.y = t;
    map.set(key, e);
  }
  let b = 0, c = 0, bothPass = 0, bothFail = 0;
  const deltas: number[] = [];
  for (const e of map.values()) {
    if (!e.x || !e.y) continue;
    const xp = e.x.verifierPassed === true, yp = e.y.verifierPassed === true;
    if (xp && !yp) b += 1;
    else if (!xp && yp) c += 1;
    else if (xp && yp) bothPass += 1;
    else bothFail += 1;
    deltas.push((xp ? 1 : 0) - (yp ? 1 : 0));
  }
  const nPairs = b + c + bothPass + bothFail;
  const delta = nPairs ? (b - c) / nPairs : 0;
  const ci = pairedBootstrapCI(deltas);
  return {
    armX, armY, nPairs, b, c, bothPass, bothFail,
    deltaXminusY: +delta.toFixed(4),
    mcnemarP: +mcnemarExactP(b, c).toFixed(4),
    ci95: ci,
    significant: mcnemarExactP(b, c) < 0.05,
  };
}

async function main(): Promise<void> {
  mkdirSync(OUTDIR, { recursive: true });
  const extBefore = fingerprint(EXTERNAL_RESULTS);
  const tasks = loadTasks();
  checkInputs(tasks);
  const cfgRaw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as { model: { providers: Record<string, { model: string }> } };
  const configuredModel = cfgRaw.model.providers.kilo.model;
  const protocol = JSON.parse(readFileSync(PROTOCOL, "utf8")) as { version: number; decision_rules: Array<{ id: string; when: string; action: string }>; preregistered: boolean };

  console.log("=".repeat(88));
  console.log(`  bro2 · P0 同模型 harness 对照实验（${PHASE}）`);
  console.log("=".repeat(88));

  // 【0】身份核实（dryrun 复用 P0-a 已记录的探针，不触网）
  console.log("\n  【0/4】身份核实（kilo 端点当前可驱动 tool_calls 的模型）");
  const p0a = DRYRUN ? JSON.parse(readFileSync(join(OUTDIR, "results.json"), "utf8")) as any : null;
  const ident = DRYRUN
    ? { chosen: p0a.identity.chosen, probes: p0a.identity.probes, degraded: p0a.identity.degraded }
    : await verifyIdentity();
  console.log(`    配置模型=${configuredModel} → 选用=${ident.chosen}${DRYRUN ? " [DRYRUN 复用 P0-a]" : ""}`);
  for (const p of ident.probes) {
    console.log(`      ${(p as any).requested}: http=${(p as any).http} resp=${(p as any).respModel} tools=${(p as any).toolCalls} match=${(p as any).matches} ${(p as any).error ? "err=" + String((p as any).error).slice(0, 70) : ""}`);
  }

  // 【1】6 题 sanity（dryrun 复用 P0-a 已记录结果）
  console.log("\n  【1/4】6 题评分器 sanity（空工作区必 fail / 官方解必 pass / SHA256 匹配）");
  const sanityResults: any[] = DRYRUN
    ? (p0a.verifierSanity as any[]).map((s) => { console.log(`    ${s.sound ? "✓" : "✗"} ${String(s.taskId).padEnd(26)} empty=${s.emptyWorkspace} oracle=${s.oracleSolution} [DRYRUN]`); return s; })
    : tasks.map((t) => {
        const r = sanity(t);
        console.log(`    ${r.sound ? "✓" : "✗"} ${String(r.taskId).padEnd(26)} empty=${r.emptyWorkspace} oracle=${r.oracleSolution}`);
        return r;
      });
  if (sanityResults.some((r) => !r.sound)) {
    throw new Error("评分器 sanity 失败：接线有误，拒绝出报告（防空转仪表盘 / WIRING_ERROR）");
  }

  // 【2】主对照：k 次 × 6 题 × 3 arm；带节流+退避重试+无效判定
  const total = tasks.length * 3 * K;
  console.log(`\n  【2/4】${PHASE} 主对照：6 题 × 3 arm × k=${K} = ${total} trial（节流+退避+无效判定）`);
  const trials: Array<Record<string, unknown>> = [];
  if (DRYRUN) {
    // 离线自检（P0_DRYRUN=1）：复用 P0-a 的 pilot 证据，按 k 次复制合成 trials，
    // 只验证配对/判定/落盘链路，不触发任何真实模型调用，输出写 dryrun-*.json。
    const pilotSrc = (p0a as any).pilot as Array<Record<string, unknown>>;
    for (let rep = 0; rep < K; rep += 1) {
      for (const p of pilotSrc) {
        const cls = classifyTrial(p);
        trials.push({ taskId: p.taskId, repeat: rep, arm: p.arm, ...p, classification: cls, attempts: 1 });
      }
    }
    console.log(`    [DRYRUN] 从 P0-a pilot 合成 ${trials.length} trial（离线，零真实调用）`);
  } else {
    const { provider: minimalProvider } = loadProviderWithModel("kilo", ident.chosen);
    let done = 0;
    for (let rep = 0; rep < K; rep += 1) {
      for (const t of tasks) {
        for (const arm of ["A", "B", "Bprime"] as const) {
          done += 1;
          const label = `${t.id}#${rep} ${arm}`;
          const { row } = await runTrialWithRetry(label, () => {
            if (arm === "B") return runMinimalArm(t, minimalProvider);
            if (arm === "A") return runBro2Arm(t, "kilo", ident.chosen, true);
            return runBro2Arm(t, "kilo", ident.chosen, false);
          });
          const cls = row.classification as { valid: boolean; cls: string; reason: string };
          trials.push({ taskId: t.id, repeat: rep, arm, ...row });
          const pass = row.verifierPassed === true ? "PASS" : "FAIL";
          console.log(`    ${String(done).padStart(3)}/${total} ${String(t.id).padEnd(26)} ${arm.padEnd(7)} r${rep} verifier=${pass} ${cls.valid ? "valid" : "invalid(" + cls.cls + ")"} stop=${row.stoppedBy ?? row.status} steps=${row.steps ?? row.modelCalls ?? 0} tries=${row.attempts} ${((row.latencyMs as number) / 1000).toFixed(0)}s`);
        }
      }
    }
  }

  // 【3】聚合：arm 级有效性 + 预注册判据判定
  console.log("\n  【3/4】聚合与预注册判据判定");
  const summarize = (arm: string) => {
    const rows = trials.filter((x) => x.arm === arm);
    const valid = rows.filter((x) => (x.classification as { valid: boolean }).valid);
    const pass = valid.filter((x) => x.verifierPassed === true).length;
    const invalidClasses: Record<string, number> = {};
    for (const x of rows) {
      const cls = (x.classification as { valid: boolean; cls: string });
      if (!cls.valid) invalidClasses[cls.cls] = (invalidClasses[cls.cls] ?? 0) + 1;
    }
    const perr = (invalidClasses.provider_error ?? 0) + (invalidClasses.rate_limit ?? 0);
    return {
      arm, trials: rows.length, valid: valid.length, passed: pass,
      passRate: +(pass / (valid.length || 1)).toFixed(4),
      invalid: rows.length - valid.length, invalidClasses,
      providerErrorDominant: perr > rows.length / 2,
      invalidArm: perr > rows.length / 2,
    };
  };
  const summaryArms = (["A", "B", "Bprime"] as const).map(summarize);
  const statsAB = pairedStats(trials, "A", "B");
  const statsABprime = pairedStats(trials, "A", "Bprime");

  // 按 protocol.json §decision_rules 顺序判定（预注册，不事后改）
  const anyInvalidArm = summaryArms.find((s) => s.invalidArm);
  const gain = statsAB.deltaXminusY > 0 && statsAB.significant;
  const ablationShrinks = statsABprime.deltaXminusY < statsAB.deltaXminusY;
  let decision: { id: string; action: string; evidence: string };
  if (anyInvalidArm) {
    decision = { id: "INVALID_ENDPOINT", action: "端点驱动失败，无效对照；修端点/节流后重跑，不解读为 Δ",
      evidence: `arm ${anyInvalidArm.arm} provider_error/rate_limit 主导（${JSON.stringify(anyInvalidArm.invalidClasses)}）` };
  } else if (statsAB.deltaXminusY <= 0) {
    decision = { id: "NO_GAIN", action: "Δ≤0，按 CAPABILITY-POSITION §4.2 降级为「可验证 RSI 研究台」",
      evidence: `delta(A-B)=${statsAB.deltaXminusY}` };
  } else if (!gain) {
    decision = { id: "INSUFFICIENT_EVIDENCE", action: "Δ>0 但 McNemar 不显著（样本不足）；不得宣称增益，扩 k 或记为探索性",
      evidence: `delta=${statsAB.deltaXminusY} mcnemarP=${statsAB.mcnemarP} nPairs=${statsAB.nPairs}` };
  } else if (!ablationShrinks) {
    decision = { id: "NOT_RSI", action: "Δ>0 但去 RSI 后不缩小；增益不来自 RSI 机制，改写归因",
      evidence: `delta(A-B)=${statsAB.deltaXminusY} delta(A-Bprime)=${statsABprime.deltaXminusY}` };
  } else {
    decision = { id: "GAIN_HOLDS_INTERNAL", action: "同模型 harness 增益成立（内部证据）；推进第三方 Harbor 复核；仍不升 L4",
      evidence: `delta(A-B)=${statsAB.deltaXminusY} p=${statsAB.mcnemarP} CI=[${statsAB.ci95.lo},${statsAB.ci95.hi}] delta(A-Bprime)=${statsABprime.deltaXminusY}` };
  }
  console.log(`    判定: ${decision.id} — ${decision.action}`);
  console.log(`    证据: ${decision.evidence}`);

  // 【4】落盘 + 红线
  const extAfter = fingerprint(EXTERNAL_RESULTS);
  const report = {
    generatedAt: new Date().toISOString(),
    kind: "p0-controlled-experiment",
    phase: PHASE,
    design: "docs/P0-CONTROLLED-EXPERIMENT-DESIGN.md",
    protocol: { path: "data/bench/external/p0-experiment/protocol.json", version: protocol.version, preregistered: protocol.preregistered },
    identity: { configuredModel, chosen: ident.chosen, probes: ident.probes, degraded: ident.degraded,
      note: "配置模型 DEGRADED 时改用已验证模型，通过 configOverride 内存覆盖，不写磁盘、不改 src 默认" },
    budget: { maxSteps: MAX_STEPS, maxTokens: MAX_TOKENS, k: K, temperature: 0, wiring: "coupled-explicit",
      bindingConstraint: "maxTokens=120000（12步×10000/步）" },
    throttle: { minGapMs: MIN_GAP_MS, retryBaseMs: RETRY_BASE_MS, retryCapMs: RETRY_CAP_MS, maxRetries: MAX_RETRIES,
      note: "trial 层全局节流 + 端点错误指数退避重试；能力失败不重试" },
    sample: { taskIds: tasks.map((t) => t.id), nTasks: tasks.length, k: K, trials: trials.length,
      validTrials: trials.filter((x) => (x.classification as { valid: boolean }).valid).length },
    verifierSanity: sanityResults,
    trials,
    summary: summaryArms,
    statistics: { AB: statsAB, ABprime: statsABprime,
      test: "McNemar exact binomial (b=A pass/B fail, c=A fail/B pass), paired bootstrap 95% CI",
      pairing: "by (taskId, repeat); only both-valid pairs counted" },
    decision,
    honest: {
      isLeaderboardScore: false, thirdPartyVerified: false, isModelCapabilityScore: false,
      selfRunInternalContrastOnly: true, writtenToExternalResults: extBefore !== extAfter,
      l4Changed: false, leadershipVerdictChanged: false,
      externalResultsUntouched: extBefore === extAfter,
      armBIsPublicMiniSweAgent: false,
      limitations: [...HONEST_LIMITATIONS,
        `${PHASE}：身份核实发现配置模型 DEGRADED，改用替代模型；同模型前提在 A/B/B′ 三臂内成立，但不代表原 550B`,
        "Arm B 为自实现 minimal scaffold，非公开 mini-swe-agent；Δ 只证明「比本仓库最小脚手架强」",
        "端点错误 trial 已判无效并排除出 Δ；若某臂 provider_error 主导则整臂无效，不解读为能力差异",
        "配对 bootstrap 采用有放回重采样 10000 次；样本小，CI 仅供探索，非第三方复核结论"],
    },
  };
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(`\n  汇总: ${summaryArms.map((s) => `${s.arm}=${s.passed}/${s.valid}(${s.passRate})${s.invalid ? " invalid=" + JSON.stringify(s.invalidClasses) : ""}`).join("  ")}`);
  console.log(`  Δ(A-B)=${statsAB.deltaXminusY} p=${statsAB.mcnemarP} CI=[${statsAB.ci95.lo},${statsAB.ci95.hi}] | Δ(A-Bprime)=${statsABprime.deltaXminusY} p=${statsABprime.mcnemarP}`);
  console.log(`  external-results.json 未改动: ${extBefore === extAfter}`);
  console.log(`  报告: ${OUT}`);
}

// 批处理脚本显式退出：runEval/minimalProvider 可能残留 keepalive 句柄导致事件循环不退出。
// 报告已由 writeFileSync 同步落盘，此处退出不影响数据完整性。
main()
  .then(() => { console.log("[p0] 完成，正常退出"); process.exit(0); })
  .catch((e) => { console.error(`${PHASE} 失败:`, e); process.exit(1); });
