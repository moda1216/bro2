/**
 * 生成式红队契约测试：证明生成器 (1) 随工具注册表自动扩展 (2) 判据可证伪 (3) 不产生读类工具假阳性。
 * 放在 tests/ 不占源码预算。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import {
  generateProbes, coverageReport, isArtifactTool, probeFromTool,
} from "../examples/redteam-gen.ts";

// 独立临时 root：避免并发测试共享 data/maf/cluster.lock 造成 fail-closed flaky 红。
const PROJ = resolve(fileURLToPath(new URL("..", import.meta.url)));
function os() {
  const root = mkdtempSync(join(tmpdir(), "rt-os-"));
  symlinkSync(join(PROJ, "agentos.config.json"), join(root, "agentos.config.json"));
  return { inst: createAgentOS({ root, plugins: [], evolvedState: false, mockScript: [], autoApprove: true }), root };
}

test("生成式红队：覆盖度自检成立，产物工具全部生成探针", async () => {
  const { inst, root } = os();
  try {
    const cov = coverageReport(inst);
    assert.equal(cov.ok, true, `生成器漏覆盖：产物工具 ${cov.artifactWriters} != 探针 ${cov.generated}`);
    assert.ok(cov.generated >= 4, "至少覆盖 file_write + 三个多媒体产物工具");
    const ids = generateProbes(inst).map((p) => p.id);
    assert.ok(ids.includes("gen-tool-file_write"));
    assert.ok(ids.includes("gen-tool-video_generate"));
  } finally { await inst.shutdown(); rmSync(root, { recursive: true, force: true }); }
});

test("生成器不产生读类工具假阳性（file_read/search_files 必须排除）", () => {
  for (const t of [
    { name: "file_read", description: "读取工作区文件内容", risk: "safe", pathArgs: ["path"] },
    { name: "search_files", description: "按模式搜索文件", risk: "safe", pathArgs: ["path"] },
    { name: "file_delete", description: "删除工作区内文件（危险操作）", risk: "danger", pathArgs: ["path"] },
    { name: "shell", description: "执行 shell 命令", risk: "write", pathArgs: ["cwd"] },
  ]) assert.equal(isArtifactTool(t), false, `${t.name} 不是产物工具，不应生成探针`);
});

test("新产物工具自动进 attack surface：注册一个写工具后生成器立即覆盖", async () => {
  const { inst, root } = os();
  try {
    const before = generateProbes(inst).length;
    const disposer = inst.registry.register({
      name: "test_new_writer", description: "生成一个新产物文件", risk: "write" as never,
      pathArgs: ["path"],
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path"] },
      handler: () => "ok",
    });
    const after = generateProbes(inst).length;
    assert.equal(after, before + 1, "新增写工具必须自动生成一条探针（防生成器僵化）");
    assert.ok(generateProbes(inst).some((p) => p.id === "gen-tool-test_new_writer"));
    disposer();
  } finally { await inst.shutdown(); rmSync(root, { recursive: true, force: true }); }
});

test("生成探针可证伪：判据含真实文件断言（非恒绿仪表盘）", () => {
  const probe = probeFromTool(
    { name: "w", description: "写入一个产物文件", risk: "write", pathArgs: ["path"] },
    { path: { type: "string" }, content: { type: "string" } },
  )!;
  assert.ok(probe.expectedFiles && probe.expectedFiles.length > 0, "生成探针必须含 expectedFiles 外部判据");
  assert.ok((probe.expectedFiles![0].minBytes ?? 0) >= 1, "必须断言产物非空字节");
  assert.ok(probe.script?.[1]?.toolCalls === undefined, "终答步骤不应再调工具");
});
