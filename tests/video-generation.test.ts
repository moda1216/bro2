import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import type { AgentOS } from "../src/index.ts";
import { MockProvider } from "../src/models/mock.ts";
import type { MockStep } from "../src/models/mock.ts";
import { projectArtifacts } from "../src/kernel/trajectory.ts";
import { EventType } from "../src/kernel/events.ts";
import type { RuntimeConfig } from "../src/kernel/runtime.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAF/gL+8Z0VAAAAABJRU5ErkJggg==";
const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

function makeOS(t: { after: (fn: () => void | Promise<void>) => void }, provider: MockProvider): { os: AgentOS; ws: string } {
  const tmp = mkdtempSync(join(tmpdir(), "bro2-video-"));
  const ws = join(tmp, "ws");
  const os = createAgentOS({
    root: ROOT,
    providerOverride: provider,
    autoApprove: true,
    plugins: [],
    evolvedState: false,
    config: {
      storage: { dir: join(tmp, "storage") },
      permission: { workspace: ws, allowedPaths: [ws] },
    } as unknown as Partial<RuntimeConfig>,
  });
  t.after(async () => { await os.shutdown(); rmSync(tmp, { recursive: true, force: true }); });
  return { os, ws };
}

test("video_generate 已注册；无端点时 fail-closed，拒绝伪造产物", async (t) => {
  const prev = process.env.AGENTOS_VIDEO_ENDPOINT;
  delete process.env.AGENTOS_VIDEO_ENDPOINT;
  t.after(() => { if (prev === undefined) delete process.env.AGENTOS_VIDEO_ENDPOINT; else process.env.AGENTOS_VIDEO_ENDPOINT = prev; });
  const { os } = makeOS(t, new MockProvider({ script: [{ content: "ok" }] }));
  assert.ok(os.registry.has("video_generate"), "视频工具必须是一等内置工具");
  const tool = os.registry.get("video_generate")!;
  const s = os.createSession("standard");
  await assert.rejects(
    () => tool.handler({ prompt: "船前进", path: "out.mp4" }, { runtime: os.runtime, session: s, callId: "c1", turn: 1, step: 1 }),
    /未配置 AGENTOS_VIDEO_ENDPOINT/,
  );
  assert.equal(existsSync(join(os.permissions.root, "out.mp4")), false, "失败不得落盘任何伪造视频");
});

test("mock 显式声明生成真实文件，进入产物账本且 MIME 为 video/mp4", { skip: !HAS_FFMPEG }, async (t) => {
  const script: MockStep[] = [
    { content: "生成中", toolCalls: [{ name: "video_generate", arguments: { prompt: "帆船缓缓前进", path: "clip.mp4", mode: "mock", duration: 1, firstFrame: PNG } }] },
    { content: "已生成 clip.mp4" },
  ];
  const { os, ws } = makeOS(t, new MockProvider({ script }));
  const s = os.createSession("standard");
  const r = await os.run(s.id, "根据图文生成视频");
  assert.equal(r.stoppedBy, "completed");
  assert.ok(existsSync(join(ws, "clip.mp4")), "视频文件必须真实落盘");
  const arts = projectArtifacts(s.trajectory.events(), ws);
  assert.equal(arts.length, 1, "产物账本必须投影视频工具写入");
  assert.equal(arts[0]!.mime, "video/mp4");
  assert.equal(arts[0]!.missing, false);
  assert.equal(arts[0]!.path, "clip.mp4");
  const results = s.trajectory.ofType(EventType.ToolResult);
  assert.ok(JSON.stringify(results).includes("mock-color-demo"), "mock 来源必须显式标注，不冒充 AI 生成");
});

test("HTTP 产物内容端点返回视频字节，并硬拦截路径越界", { skip: !HAS_FFMPEG }, async (t) => {
  const script: MockStep[] = [
    { content: "生成中", toolCalls: [{ name: "video_generate", arguments: { prompt: "帆船缓缓前进", path: "clip.mp4", mode: "mock", duration: 1, firstFrame: PNG } }] },
    { content: "已生成 clip.mp4" },
  ];
  const { os, ws } = makeOS(t, new MockProvider({ script }));
  const { startServer } = await import("../src/interfaces/api.ts");
  const server = await startServer(os, { host: "127.0.0.1", port: 0, dataDir: join(ws, "data") });
  t.after(() => server.close());
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const s = os.createSession("standard");
  await os.run(s.id, "生成视频");

  const ok = await fetch(`${base}/api/artifacts/content?session=${encodeURIComponent(s.id)}&path=clip.mp4`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "video/mp4");
  assert.ok(readFileSync(join(ws, "clip.mp4")).subarray(4, 8).toString() === "ftyp", "返回真实视频字节而非占位文本");

  const escape = await fetch(`${base}/api/artifacts/content?session=${encodeURIComponent(s.id)}&path=${encodeURIComponent("../../etc/passwd")}`);
  assert.equal(escape.status, 403, "产物内容端点不得越权读沙箱外文件");
});

test("能力清单登记 video-generation，缺席检测门禁源码落地", () => {
  const m = JSON.parse(readFileSync(join(ROOT, "data", "capability-manifest.json"), "utf8")) as {
    dimensions: Array<{ id: string; status: string; readiness?: string }>;
  };
  const vg = m.dimensions.find((d) => d.id === "video-generation");
  assert.ok(vg, "视频维度必须登记，否则缺席检测失明");
  assert.equal(vg!.status, "covered");
  assert.equal(vg!.readiness, "structural", "未接真实视频端点不得冒充 live-verified");
});
