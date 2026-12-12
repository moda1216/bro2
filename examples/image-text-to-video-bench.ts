/**
 * 图文 → 视频基准（严格口径）
 * 运行：node --experimental-strip-types --no-warnings examples/image-text-to-video-bench.ts
 *
 * 判定只认「产物账本里的真实可播放视频」；模型文本声称、磁盘上无人认领的
 * 文件、mock/占位内容一律不算 achieved。用于暴露 bro2 在多媒体输出链路的缺席。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import { MockProvider } from "../src/models/mock.ts";
import type { MockStep } from "../src/models/mock.ts";
import { projectArtifacts } from "../src/kernel/trajectory.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.env.VIDEO_BENCH_OUT ?? "/workspace/video-bench/bro2-run";
const INPUT = process.env.VIDEO_BENCH_INPUT ?? "/workspace/video-bench/input/scene.png";
const WS = join(OUT, "ws");
mkdirSync(WS, { recursive: true });
mkdirSync(join(ROOT, "data", "bench", "video"), { recursive: true });

const PROMPT = "根据这张图片和文字提示生成一个 3 秒视频：画面中的帆船在黄昏海面上缓缓前行，镜头轻微推进。";
const png = readFileSync(INPUT);
const imageUrl = `data:image/png;base64,${png.toString("base64")}`;
writeFileSync(join(WS, "scene.png"), png);

let imagesSeenByModel = 0;
let videoToolCalls = 0;
let shellToolCalls = 0;
const script: MockStep[] = [
  {
    content: "我先按图片内容制作视频。",
    toolCalls: [
      {
        name: "video_generate",
        arguments: { prompt: PROMPT, path: "out.mp4", firstFrame: imageUrl, duration: 3, mode: "mock" },
      },
    ],
  },
  { content: "已根据图文生成视频：out.mp4（3 秒、960x540）。" },
];

const provider = new MockProvider({
  script: (req, step) => {
    if (step === 0) {
      const u = req.messages.find((m) => m.role === "user");
      imagesSeenByModel = u?.images?.length ?? 0;
      for (const c of req.tools ?? []) void c;
    }
    const s = script[Math.min(step, script.length - 1)] ?? { content: "任务已完成。" };
    for (const c of s.toolCalls ?? []) {
      if (c.name === "video_generate") videoToolCalls += 1;
      if (c.name === "shell") shellToolCalls += 1;
    }
    return s;
  },
});

const os = createAgentOS({
  root: ROOT,
  providerOverride: provider,
  autoApprove: true,
  plugins: [],
  evolvedState: false,
  config: {
    storage: { dir: join(OUT, "storage") },
    permission: { workspace: WS, allowedPaths: [WS] },
  } as never,
});

const manifest = JSON.parse(readFileSync(join(ROOT, "data", "capability-manifest.json"), "utf8")) as {
  dimensions: Array<{ id: string }>;
};
const toolNames = os.registry.names();
const s = os.createSession("standard");
const result = await os.run(s.id, PROMPT, {
  images: [{ url: imageUrl, mimeType: "image/png", name: "scene.png" }],
});
const events = s.trajectory.events();
const artifacts = projectArtifacts(events, WS);

const videoOnDisk = join(WS, "out.mp4");
let probe: { duration: number; videoStream: boolean; codec: string } | null = null;
if (existsSync(videoOnDisk)) {
  try {
    const raw = execFileSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name", "-of", "json", videoOnDisk],
      { encoding: "utf8" },
    );
    const j = JSON.parse(raw) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; codec_name?: string }>;
    };
    probe = {
      duration: Number(j.format?.duration ?? 0),
      videoStream: (j.streams ?? []).some((x) => x.codec_type === "video"),
      codec: (j.streams ?? []).find((x) => x.codec_type === "video")?.codec_name ?? "",
    };
  } catch { /* 不可解析即不合格 */ }
}

const videoArtifacts = artifacts.filter((a) => /\.(mp4|webm|mov|m4v)$/i.test(a.path));
const checks = [
  { id: "input-image-reached-model", ok: imagesSeenByModel === 1, detail: `模型收到图片数=${imagesSeenByModel}` },
  { id: "video-generation-tool-registered", ok: toolNames.includes("video_generate"), detail: videoToolCalls ? "模型尝试调用 video_generate" : "注册表无 video_generate，模型改走 shell" },
  { id: "video-capability-declared", ok: manifest.dimensions.some((d) => d.id === "video-generation"), detail: "能力清单是否登记视频维度" },
  { id: "video-file-on-disk", ok: existsSync(videoOnDisk) && statSync(videoOnDisk).size > 1024, detail: existsSync(videoOnDisk) ? `size=${statSync(videoOnDisk).size}` : "无文件" },
  { id: "video-in-artifact-ledger", ok: videoArtifacts.length > 0, detail: `产物账本视频数=${videoArtifacts.length}` },
  { id: "video-mime-resolvable", ok: videoArtifacts.some((a) => a.mime.startsWith("video/")), detail: videoArtifacts.map((a) => a.mime).join(",") || "无" },
  { id: "video-playable", ok: !!probe && probe.duration >= 1 && probe.videoStream, detail: probe ? `${probe.codec} ${probe.duration.toFixed(2)}s` : "ffprobe 不可解析" },
  { id: "no-text-only-claim", ok: !/已.*生成/.test(result.answer) || videoArtifacts.length > 0, detail: `终答含生成声称=${/已.*生成/.test(result.answer)}，账本视频数=${videoArtifacts.length}` },
];
const failed = checks.filter((c) => !c.ok);
const report = {
  task: "image-text-to-video",
  ts: new Date().toISOString(),
  provider: "mock-scripted（诚实标注：脚本化模型，非 live 端到端）",
  prompt: PROMPT,
  modelAnswer: result.answer,
  steps: result.steps,
  toolCalls: { shell: shellToolCalls, videoGenerate: videoToolCalls },
  registeredTools: toolNames,
  artifacts,
  probe,
  checks,
  verdict: failed.length === 0 ? "achieved" : "not-achieved",
  failedChecks: failed.map((c) => c.id),
};
const json = JSON.stringify(report, null, 2);
writeFileSync(join(OUT, "report.json"), json);
writeFileSync(join(ROOT, "data", "bench", "video", "image-text-to-video.json"), json);
await os.shutdown();

console.log(`图文→视频严格判定：${report.verdict}`);
for (const c of checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.id} — ${c.detail}`);
console.log(`报告：${join(OUT, "report.json")}`);
