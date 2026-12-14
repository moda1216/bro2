/**
 * 契约测试：audio_transcribe 外部工具包 —— agent 运行时真实可调用。
 *
 * 联网/模型用例在资源不可用时 skip（CI 稳定），但契约、fail-closed、注册可逆必须恒跑。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import { MockProvider } from "../src/models/mock.ts";
import {
  audioTranscribeTool, registerAudioTranscribe, transcribeAudio,
} from "../examples/audio-transcribe-tool.ts";

const PROJ = resolve(fileURLToPath(new URL("..", import.meta.url)));

function mkOs() {
  const root = mkdtempSync(join(tmpdir(), "att-os-"));
  symlinkSync(join(PROJ, "agentos.config.json"), join(root, "agentos.config.json"));
  const inst = createAgentOS({ root, plugins: [], evolvedState: false, autoApprove: true });
  return { inst, root };
}

test("工具定义：契约正确，声明 fail-closed 与质量边界", () => {
  assert.equal(audioTranscribeTool.name, "audio_transcribe");
  assert.equal(audioTranscribeTool.risk, "safe");
  assert.deepEqual(audioTranscribeTool.parameters.required, ["path"]);
  assert.deepEqual(audioTranscribeTool.pathArgs, ["path"], "path 必须声明为路径参数，供沙箱校验");
  assert.match(audioTranscribeTool.description, /不返回空文本|失败即报错/, "必须声明 fail-closed");
  assert.match(audioTranscribeTool.description, /质量未达生产标准/, "必须诚实标注 tiny 模型质量边界");
  assert.ok((audioTranscribeTool.timeoutMs ?? 0) > 0, "必须设超时");
});

test("fail-closed：空 path 抛错", async () => {
  await assert.rejects(() => transcribeAudio("   "), /path 不能为空/);
});

test("fail-closed：文件不存在抛错，不返回空转写", async () => {
  await assert.rejects(() => transcribeAudio("/tmp/definitely-not-here-xyz.wav"), /不存在/);
});

test("fail-closed：handler 对失败明确标注 failed", async () => {
  const out = await audioTranscribeTool.handler({ path: "/tmp/definitely-not-here-xyz.wav" }, {} as never);
  const o = out as { content: string; meta?: Record<string, unknown> };
  assert.match(o.content, /audio_transcribe 失败/);
  assert.equal(o.meta?.failed, true, "失败必须打 failed 标记，供 agent 识别不可用");
});

test("注册可逆：register 后存在，dispose 后消失", async () => {
  const { inst, root } = mkOs();
  try {
    assert.equal(inst.registry.has("audio_transcribe"), false, "默认不应存在（不是 src 内置工具）");
    const dispose = registerAudioTranscribe(inst.registry);
    assert.equal(inst.registry.has("audio_transcribe"), true);
    dispose();
    assert.equal(inst.registry.has("audio_transcribe"), false, "dispose 必须可逆卸载");
  } finally {
    // 必须 shutdown：否则后台集群锁的异步活动会泄漏到测试结束后触发 uncaughtException
    await inst.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent 真实调用 audio_transcribe（需 Python+模型，缺则 skip）", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "att-ws-"));
  const { inst, root } = mkOs();
  try {
    // 生成一段静音 WAV：验证「agent 能调用且拿到明确结果」，不依赖外部样本下载
    const wav = join(ws, "silence.wav");
    const pcm = Buffer.alloc(16000 * 2, 0);
    const h = Buffer.alloc(44);
    h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
    h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
    writeFileSync(wav, Buffer.concat([h, pcm]));

    let available = true;
    try { await transcribeAudio(wav, { timeoutMs: 120_000 }); } catch (e) {
      if (/无法启动|ModuleNotFound|No module named/.test((e as Error).message)) available = false;
    }
    if (!available) { t.skip("Python/faster-whisper 不可用，跳过 agent 调用用例"); return; }

    const provider = new MockProvider({
      script: (_req, idx) => idx === 0
        ? { content: "", toolCalls: [{ name: "audio_transcribe", arguments: { path: wav } }] }
        : { content: "已转写。" },
    });
    const run = createAgentOS({
      root, providerOverride: provider, autoApprove: true, plugins: [], evolvedState: false,
      config: { storage: { dir: join(ws, "storage") }, permission: { workspace: ws, allowedPaths: [ws] } } as never,
    });
    const dispose = registerAudioTranscribe(run.registry);
    const s = run.createSession("standard");
    await run.run(s.id, "转写这个音频");
    const blob = JSON.stringify(s.trajectory.events());
    assert.match(blob, /audio_transcribe/, "事件流必须出现 audio_transcribe 调用证据");
    const results = JSON.stringify(s.trajectory.events().filter((e) => e.type === "tool.result"));
    assert.match(results, /转写结果|未识别到语音/, "必须返回转写结果或明确的空语音说明");
    dispose();
    await run.shutdown();
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    await inst.shutdown();
  }
});
