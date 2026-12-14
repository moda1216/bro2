/**
 * 契约测试：audio-input / web-search 两个可行性适配器的证据完整性与判据可证伪性。
 *
 * 只读已入库证据与源码，不在测试里起网络/模型 —— 保证 CI 稳定。
 * 判据本身的可证伪性由适配器运行时保证（STT: 空转写 WER 必须不达标；
 * web-search: 乱码查询不得继承原主题），这里防的是「有人把适配器改成恒绿假证据」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");
const readJson = (p: string): Record<string, unknown> => JSON.parse(read(p));

/** 关键词附近（前后 window 字符内）必须出现 needle —— 顺序无关，避免误判 throw/消息的书写次序。 */
function near(src: string, keyword: string, needle: string, window = 240): boolean {
  const i = src.indexOf(keyword);
  if (i < 0) return false;
  return src.slice(Math.max(0, i - window), i + window).includes(needle);
}

test("STT 适配器：证据含 ground truth 判据且 WER 达标", () => {
  const ev = readJson("data/evidence/stt-whisper.json");
  assert.equal(ev.status, "structural-feasibility-proven");
  const c = ev.checks as Record<string, unknown>;
  assert.equal(c.fasterWhisperImportable, true);
  assert.equal(typeof c.avgWer, "number");
  assert.ok((c.avgWer as number) > 0, "WER 为 0 反而可疑（可能 ref/hyp 被同源填充）");
  assert.ok((c.avgWer as number) <= (c.werThreshold as number), "avgWer 必须不超过阈值");
  assert.equal(c.criterionFalsifiable, true);
  assert.ok((c.transcribedSamples as number) >= 1);
  assert.ok((c.datasetRows as number) >= (c.transcribedSamples as number));
  const samples = ev.samples as Array<{ ref: string; hyp: string; wer: number }>;
  assert.ok(samples.length >= 1, "必须保留逐条 ref/hyp 以便人工复核");
  for (const s of samples) {
    assert.ok(s.ref.length > 0 && s.hyp.length > 0, "ref/hyp 不得为空");
    assert.ok(s.wer >= 0 && s.wer <= 1, `WER 越界: ${s.wer}`);
  }
});

test("STT 适配器：源码必须保留外部判据与 fail-closed，防恒绿", () => {
  const src = read("examples/stt-whisper.ts");
  assert.match(src, /WER_THRESHOLD/, "必须存在 WER 阈值判据");
  assert.ok(near(src, "avgWer > WER_THRESHOLD", "throw"), "WER 超阈值必须 fail-closed");
  assert.ok(near(src, "判据自检失败", "throw"), "必须含判据可证伪自检（空转写不得达标）");
  assert.match(src, /process\.exitCode = 1/, "失败必须非零退出");
  assert.match(src, /ground truth|groundTruth/, "必须使用带 ground truth 的样本");
  assert.match(src, /SAMPLE_URL|urlretrieve/, "样本必须可复现自下载，不得依赖手工放置的临时文件");
});

test("web-search 适配器：证据含可解析结果与可证伪对照", () => {
  const ev = readJson("data/evidence/web-search.json");
  assert.equal(ev.status, "structural-feasibility-proven");
  const c = ev.checks as Record<string, unknown>;
  assert.equal(c.keylessReachable, true);
  assert.ok((c.parsedResults as number) >= (c.minResultsRequired as number));
  assert.ok((c.topicalHits as number) >= Math.ceil((c.parsedResults as number) / 2), "结果必须与查询主题相关");
  const junk = c.falsifiableJunkQuery as { parsed: number; topical: number };
  assert.ok(junk.topical < Math.ceil(junk.parsed / 2), "乱码查询不得继承原主题（判据可证伪）");
  const hits = ev.sampleHits as Array<{ title: string; url: string }>;
  assert.ok(hits.length >= 1);
  for (const h of hits) assert.match(h.url, /^https?:\/\//, "结果 url 必须是绝对地址");
});

test("web-search 适配器：源码必须保留相关性判据与 fail-closed", () => {
  const src = read("examples/web-search.ts");
  assert.match(src, /b_algo/, "必须解析真实结果块结构");
  assert.ok(near(src, "相关性判据失败", "throw"), "相关性不足必须 fail-closed");
  assert.ok(near(src, "判据自检失败", "throw"), "必须含乱码查询对照自检");
  assert.match(src, /process\.exitCode = 1/, "失败必须非零退出");
  assert.match(src, /BRO2_SEARCH_ENDPOINT/, "端点必须可覆盖，不硬编码到不可换");
});

test("两个适配器都诚实标注边界：非一等工具、不产生能力分数", () => {
  for (const f of ["data/evidence/stt-whisper.json", "data/evidence/web-search.json"]) {
    const b = String(readJson(f).boundary ?? "");
    assert.match(b, /非 agent 一等工具/, `${f} 必须声明非一等工具`);
    assert.match(b, /不产生能力分数/, `${f} 必须声明不产生能力分数`);
  }
});

test("统一入口：三个工具包一次性注册且可逆卸载", async () => {
  const { mkdtempSync, rmSync, symlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { createAgentOS } = await import("../src/index.ts");
  const { registerCapabilityTools, CAPABILITY_TOOLS } = await import("../examples/capability-tools.ts");

  const PROJ = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const root = mkdtempSync(join(tmpdir(), "captools-"));
  symlinkSync(join(PROJ, "agentos.config.json"), join(root, "agentos.config.json"));
  const os = createAgentOS({ root, plugins: [], evolvedState: false, autoApprove: true });
  try {
    assert.equal(CAPABILITY_TOOLS.length, 3, "应含 web_search / audio_transcribe / browser_control");
    for (const t of CAPABILITY_TOOLS) assert.equal(os.registry.has(t.name), false, `${t.name} 默认不应存在`);
    const dispose = registerCapabilityTools(os.registry);
    for (const t of CAPABILITY_TOOLS) assert.equal(os.registry.has(t.name), true, `${t.name} 注册后必须可被 agent 看到`);
    dispose();
    for (const t of CAPABILITY_TOOLS) assert.equal(os.registry.has(t.name), false, `${t.name} 必须可逆卸载`);
  } finally {
    await os.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
