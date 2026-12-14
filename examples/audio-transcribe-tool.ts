/**
 * bro2 · audio_transcribe 外部工具包（agent 运行时真实可调用，非仅可行性适配器）
 * ----------------------------------------------------------------
 * 动机：examples/stt-whisper.ts 已用带 ground truth 的 WER 判据证伪「无 STT 资源」，
 * 但 agent 运行时仍没有 audio_transcribe 工具。一等工具化受阻于源码预算（src 仅余
 * 2 行），而 `AgentOS.registry` 对外暴露且 `register()` 返回 disposer，因此可在
 * src 预算之外提供**真正可被 agent 调用**的工具。
 *
 * 诚实边界（不画皮）：
 *  - 这是「预算外的一等可调用」，不是 src 内置工具（未进 ALL_BUILTIN_TOOLS）。
 *  - 走外部 Python（faster-whisper）+ 模型下载；缺任一即 fail-closed，不返回空转写。
 *  - 默认 tiny 模型 WER≈9%：能转写，非质量达标；生产应换更大模型或正式 STT 端点。
 *  - 不产生能力分数。
 *
 * 用法：
 *   const dispose = registerAudioTranscribe(os.registry);
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { RiskLevel } from "../src/tools/registry.ts";
import type { ToolDef, ToolRegistry } from "../src/tools/registry.ts";

const PY = process.env.BRO2_PYTHON || "python3.11";
const MODEL = process.env.BRO2_STT_MODEL || "tiny";
const MODEL_DIR = process.env.BRO2_STT_MODEL_DIR || "/tmp/whisper-models";
const HF_ENDPOINT = process.env.HF_ENDPOINT || "https://hf-mirror.com";

export interface TranscriptSegment { start: number; end: number; text: string }
export interface TranscriptResult { text: string; language: string; duration: number; segments: TranscriptSegment[] }

const PY_SCRIPT = `
import sys, json, os
os.environ.setdefault("HF_ENDPOINT", ${JSON.stringify(HF_ENDPOINT)})
from faster_whisper import WhisperModel
path, model_name, model_dir = sys.argv[1], sys.argv[2], sys.argv[3]
m = WhisperModel(model_name, device="cpu", compute_type="int8", download_root=model_dir)
segs, info = m.transcribe(path, beam_size=1)
out = {"text": "", "language": info.language, "duration": round(float(info.duration), 3), "segments": []}
for s in segs:
    t = s.text.strip()
    if not t: continue
    out["segments"].append({"start": round(float(s.start), 2), "end": round(float(s.end), 2), "text": t})
    out["text"] = (out["text"] + " " + t).strip()
print("JSON" + json.dumps(out, ensure_ascii=False))
`;

/** 转写音频文件。失败即抛错（fail-closed），不返回空文本冒充成功。 */
export function transcribeAudio(
  audioPath: string,
  opts: { model?: string; timeoutMs?: number } = {},
): Promise<TranscriptResult> {
  const p = String(audioPath ?? "").trim();
  if (!p) return Promise.reject(new Error("path 不能为空"));
  const abs = isAbsolute(p) ? p : resolve(process.cwd(), p);
  if (!existsSync(abs)) return Promise.reject(new Error(`音频文件不存在: ${abs}`));

  const model = opts.model || MODEL;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(PY, ["-c", PY_SCRIPT, abs, model, MODEL_DIR], {
      env: { ...process.env, HF_ENDPOINT },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`转写超时（${timeoutMs}ms）`)); }, timeoutMs);
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`无法启动 ${PY}: ${e.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`转写失败（exit ${code}）：${err.trim().slice(0, 300)}`));
      const line = out.split("\n").find((l) => l.startsWith("JSON"));
      if (!line) return reject(new Error(`未取得转写结果：${out.slice(0, 200)}`));
      try { resolvePromise(JSON.parse(line.slice(4)) as TranscriptResult); }
      catch (e) { reject(new Error(`转写结果不可解析：${(e as Error).message}`)); }
    });
  });
}

export const audioTranscribeTool: ToolDef<{ path: string; model?: string }> = {
  name: "audio_transcribe",
  description:
    "把音频文件转写为文本（本地 faster-whisper，免 npm 依赖）。返回全文与分段时间戳。"
    + "缺 Python/模型或转写失败即报错，不返回空文本冒充成功。默认 tiny 模型，质量未达生产标准。",
  risk: RiskLevel.Safe,
  pathArgs: ["path"],
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "音频文件路径（wav/mp3/flac/m4a 等）" },
      model: { type: "string", description: `whisper 模型名，默认 ${MODEL}；质量要求高时用 small/medium` },
    },
    required: ["path"],
    additionalProperties: false,
  },
  timeoutMs: 320_000,
  handler: async (args) => {
    try {
      const r = await transcribeAudio(String(args.path ?? ""), { model: args.model ? String(args.model) : undefined });
      if (!r.text) return { content: "转写完成但未识别到语音内容（静音或非语音音频）。", meta: { empty: true, ...r } };
      return {
        content: `转写结果（${r.language}，${r.duration}s）：\n${r.text}`,
        meta: { ...r, model: args.model || MODEL },
      };
    } catch (err) {
      return { content: `audio_transcribe 失败：${err instanceof Error ? err.message : String(err)}`, meta: { failed: true } };
    }
  },
};

export function registerAudioTranscribe(registry: ToolRegistry): () => void {
  return registry.register(audioTranscribeTool);
}
