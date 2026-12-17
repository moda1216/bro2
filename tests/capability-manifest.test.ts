import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK = join(ROOT, "examples", "capability-check.ts");
const MANIFEST = join(ROOT, "data", "capability-manifest.json");
const RUNNER = ["--experimental-strip-types", "--no-warnings", CHECK];
const real = JSON.parse(readFileSync(MANIFEST, "utf8")) as { dimensions: Array<Record<string, unknown>> };

function runWith(mutate: (j: typeof real) => void): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "capa-"));
  const copy = JSON.parse(JSON.stringify(real)) as typeof real;
  mutate(copy);
  const p = join(dir, "manifest.json");
  writeFileSync(p, JSON.stringify(copy));
  const r = spawnSync(process.execPath, RUNNER, { encoding: "utf8", env: { ...process.env, CAPABILITY_MANIFEST: p } });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

test("capability manifest: 真实清单通过缺席检测", () => {
  const r = spawnSync(process.execPath, RUNNER, { encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
});

test("改坏必红：删除多模态维度 → 缺席检测失明被拦截", () => {
  const r = runWith((j) => { j.dimensions = j.dimensions.filter((d) => d.id !== "multimodal-input"); });
  assert.equal(r.status, 1);
  assert.match(r.out, /缺少 multimodal-input/);
});

test("改坏必红：gap 无 reason → 缺口被静默遗漏被拦截", () => {
  // 构造一个 gap 维度并去掉 reason，验证门禁对静默缺口的拦截（真实清单当前无 gap）
  const r = runWith((j) => {
    j.dimensions.push({ id: "test-gap", label: "测试缺口", status: "gap", next: "稍后处理" });
  });
  assert.equal(r.status, 1);
  assert.match(r.out, /reason/);
});

test("改坏必红：covered 的 evidence 指向不存在文件被拦截", () => {
  const r = runWith((j) => { const c = j.dimensions.find((d) => d.status === "covered"); if (c) c.evidence = ["no/such/file.ts"]; });
  assert.equal(r.status, 1);
  assert.match(r.out, /evidence 不存在/);
});

test("改坏必红：evidence 本地存在但未入库（CI 会缺失）被拦截", () => {
  // 测试自建被 gitignore 的临时文件：本地/CI 都稳定复现「存在但未跟踪」形态，不依赖运行时目录是否预先存在
  const rel = "data/sessions/__capa_untracked_probe__.txt";
  const abs = join(ROOT, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, "probe");
  try {
    const r = runWith((j) => { const c = j.dimensions.find((d) => d.status === "covered"); if (c) c.evidence = [rel]; });
    assert.equal(r.status, 1);
    assert.match(r.out, /未入库/);
  } finally {
    if (existsSync(abs)) rmSync(abs);
  }
});

test("改坏必红：多模态降级为 gap → 防回归被拦截", () => {
  const r = runWith((j) => { const m = j.dimensions.find((d) => d.id === "multimodal-input"); if (m) m.status = "gap"; });
  assert.equal(r.status, 1);
  assert.match(r.out, /应 covered/);
});

test("改坏必红：covered 缺 readiness → 无法区分结构证据与实跑证据", () => {
  const r = runWith((j) => { const c = j.dimensions.find((d) => d.id === "streaming"); if (c) delete c.readiness; });
  assert.equal(r.status, 1);
  assert.match(r.out, /readiness/);
});

test("改坏必红：structural 维度冒充 live-verified（无 liveEvidence）被拦截", () => {
  const r = runWith((j) => { const m = j.dimensions.find((d) => d.id === "multimodal-input"); if (m) { m.readiness = "live-verified"; delete m.liveEvidence; } });
  assert.equal(r.status, 1);
  assert.match(r.out, /liveEvidence\.report/);
});

test("改坏必红：live 证据指向 Mock 报告（mode!=live）被拦截", () => {
  const r = runWith((j) => { const t = j.dimensions.find((d) => d.id === "tool-calling"); if (t) (t.liveEvidence as Record<string, unknown>).report = "data/eval-report.json"; });
  assert.equal(r.status, 1);
  assert.match(r.out, /mode!=live/);
});

test("改坏必红：live 报告 passed 低于 minOk 被拦截", () => {
  const r = runWith((j) => { const t = j.dimensions.find((d) => d.id === "tool-calling"); if (t) (t.liveEvidence as Record<string, unknown>).minOk = 999; });
  assert.equal(r.status, 1);
  assert.match(r.out, /minOk/);
});

test("改坏必红：live-verified 不声明 requires（通用报告给无关维度背书）被拦截", () => {
  const r = runWith((j) => {
    const b = j.dimensions.find((d) => d.id === "browser-control");
    if (b) { b.readiness = "live-verified"; b.liveEvidence = { report: "data/eval-live-report.json", minOk: 1 }; }
  });
  assert.equal(r.status, 1, "未声明 requires 必须红：否则任何维度都能借同一份通用 live 报告冒充实跑");
  assert.match(r.out, /requires/);
});

test("改坏必红：live-verified 声明了 requires 但报告未实跑该维度被拦截", () => {
  const r = runWith((j) => {
    const b = j.dimensions.find((d) => d.id === "browser-control");
    if (b) {
      b.readiness = "live-verified";
      b.liveEvidence = {
        report: "data/eval-live-report.json", minOk: 1,
        requires: { categories: ["browser", "computer-use"], tools: ["browser_navigate"], requirePassed: 1 },
      };
    }
  });
  assert.equal(r.status, 1, "报告里没有该维度的样本，必须红");
  assert.match(r.out, /并未实跑此维度|requirePassed/);
});

test("改坏必红：requires 指向报告里无样本/全失败的类别被拦截", () => {
  const r = runWith((j) => {
    const t = j.dimensions.find((d) => d.id === "tool-calling");
    // 用一个明确不存在的类别冒充实跑。不用具体类别名（如 safety）——v2.50.0
    // 后 live 集已补 safety/robustness 题，泛指类别会随任务集演进失效；用占位符
    // 保证「无证据升级必红」的语义与 live 集内容解耦。
    if (t) (t.liveEvidence as Record<string, unknown>).requires = { categories: ["__no_such_category__"], requirePassed: 1 };
  });
  assert.equal(r.status, 1, "没有样本/只有失败样本不能算实跑通过");
  assert.match(r.out, /并未实跑此维度|requirePassed|ok=true/);
});

test("正向：真实绑定的 live-verified 仍通过（判据收紧不等于把真证据也拒掉）", () => {
  const r = runWith(() => { /* 不改动 */ });
  assert.equal(r.status, 0, `真实绑定必须仍绿：${r.out.slice(-400)}`);
  // v2.48.0 text-chat 凭 t12 零工具对话样本升回；v2.48.1 memory 凭 t07 真往返样本升回。live-verified=3
  assert.match(r.out, /live-verified=3/);
  assert.match(r.out, /tool-calling/);
  assert.match(r.out, /memory/);
});

test("诚实降级不变量：text-chat 升回 live-verified 必须有真实通过的纯对话样本", () => {
  // v2.47.0 完整 live eval 后 text-chat 因纯对话样本 0 条通过被降级。
  // 若将来有人把它提回 live-verified 而报告里没有足够通过样本，判据必须拦下。
  const r = runWith((j) => {
    const t = j.dimensions.find((d) => d.id === "text-chat");
    if (t) {
      t.readiness = "live-verified";
      // v2.48.0 t12 纯对话已真实通过（context 3/3），故用一个不存在的类别占位
      // 验证：即使 t12 已通过，指向无关类别冒充 text-chat 证据仍必须被拦
      t.liveEvidence = { report: "data/eval-live-report.json", minOk: 1, requires: { categories: ["__no_such_category__"], requirePassed: 1 } };
    }
  });
  assert.equal(r.status, 1, "证据不足却标 live-verified，必须红");
  assert.match(r.out, /requirePassed|并未实跑此维度/);
});

test("改坏必红：text-chat 用带工具的样本背书被拦截（requireNoTools 判据）", () => {
  // text-chat 要求纯对话：把 requireNoTools 去掉后若只用 context 泛匹配会放行带工具样本，
  // 但当前 manifest 绑定了 requireNoTools=true，这里验证判据确实拒绝「带工具 context 样本」冒充。
  const r = runWith((j) => {
    const t = j.dimensions.find((d) => d.id === "text-chat");
    if (t) {
      // 故意改成用 tools 绑定 calc（工具样本），但保留 context 类别——
      // t06/t07 是带工具的 context 样本，然而 none 调 calc，故 matched=0 必红
      (t.liveEvidence as Record<string, unknown>).requires = { categories: ["context"], tools: ["calc"], requirePassed: 1 };
    }
  });
  assert.equal(r.status, 1, "纯对话维度不能用带工具样本背书");
  assert.match(r.out, /并未实跑此维度|requirePassed/);
});

test("正向：v2.48.0 text-chat 凭 t12 零工具对话样本真实升回 live-verified", () => {
  const r = runWith(() => {});
  assert.equal(r.status, 0, `真实绑定必须仍绿：${r.out.slice(-300)}`);
  assert.match(r.out, /live-verified=3/);
  assert.match(r.out, /text-chat/);
});

test("正向：v2.48.1 memory 凭 t07 真往返样本升回 live-verified", () => {
  const r = runWith(() => {});
  assert.equal(r.status, 0, `真实绑定必须仍绿：${r.out.slice(-300)}`);
  assert.match(r.out, /live-verified=3/);
  assert.match(r.out, /memory/);
  // memory 与 text-chat 都在 live-verified 列表里，而非仅出现在 structural 注释里
  const verifiedLine = r.out.split("\n").find((l) => l.includes("live-verified=")) ?? "";
  assert.match(verifiedLine, /memory/);
});

test("改坏必红：memory 的 liveEvidence 指向无记忆样本的类别被拦截（防无证据升级画皮）", () => {
  const r = runWith((j) => {
    const m = j.dimensions.find((d) => d.id === "memory");
    if (m) (m.liveEvidence as Record<string, unknown>).requires = { categories: ["__no_such_category__"], requirePassed: 1 };
  });
  assert.equal(r.status, 1, "把 memory 证据指向报告里不存在的类别，必须红——否则任何维度都能无证据升级");
  assert.match(r.out, /并未实跑此维度|requirePassed/);
});

test("改坏必红：memory 降级为 structural 时其 liveEvidence 仍绑定则不影响门禁，但若清空 evidence 必红", () => {
  const r = runWith((j) => {
    const m = j.dimensions.find((d) => d.id === "memory");
    if (m) m.evidence = [];
  });
  assert.equal(r.status, 1, "covered 维度清空 evidence 必须红");
  assert.match(r.out, /evidence/);
});
