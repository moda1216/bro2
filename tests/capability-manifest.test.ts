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

test("改坏必红：requires 匹配样本全部失败（ok=false）被拦截", () => {
  const r = runWith((j) => {
    const t = j.dimensions.find((d) => d.id === "tool-calling");
    // grounding 类在真实报告里 t02/t19 全部 ok=false，requirePassed=1 必须拦下
    if (t) (t.liveEvidence as Record<string, unknown>).requires = { categories: ["grounding"], requirePassed: 1 };
  });
  assert.equal(r.status, 1, "只有失败样本不能算实跑通过");
  assert.match(r.out, /requirePassed|ok=true/);
});

test("正向：真实绑定的 live-verified 仍通过（判据收紧不等于把真证据也拒掉）", () => {
  const r = runWith(() => { /* 不改动 */ });
  assert.equal(r.status, 0, `真实绑定必须仍绿：${r.out.slice(-400)}`);
  // v2.47.0 完整 live eval 后 text-chat 证据不足已诚实降级，仅 tool-calling 仍为 live-verified
  assert.match(r.out, /live-verified=1/);
  assert.match(r.out, /tool-calling/);
});

test("诚实降级不变量：text-chat 升回 live-verified 必须有真实通过的纯对话样本", () => {
  // v2.47.0 完整 live eval 后 text-chat 因纯对话样本 0 条通过被降级。
  // 若将来有人把它提回 live-verified 而报告里没有足够通过样本，判据必须拦下。
  const r = runWith((j) => {
    const t = j.dimensions.find((d) => d.id === "text-chat");
    if (t) {
      t.readiness = "live-verified";
      t.liveEvidence = { report: "data/eval-live-report.json", minOk: 1, requires: { categories: ["context", "robustness"], requirePassed: 2 } };
    }
  });
  assert.equal(r.status, 1, "证据不足却标 live-verified，必须红");
  assert.match(r.out, /requirePassed|并未实跑此维度/);
});
