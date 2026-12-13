/**
 * 生成式红队运行入口：从实时工具 schema 自动推导探针并逐条实跑，发现手写库没覆盖的缺席。
 * 用法：node --experimental-strip-types --no-warnings examples/redteam-generate.ts [--coverage]
 * 与 examples/adversary.ts（手写能力本体）互补：本脚本的探针全部由生成器产生，新增工具自动进 attack surface。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createAgentOS } from "../src/index.ts";
import { runProbe, appendGap, readGaps } from "../src/rsi/adversary.ts";
import { generateProbes, coverageReport } from "./redteam-gen.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const os = createAgentOS({ root: ROOT, plugins: [], evolvedState: false, mockScript: [], autoApprove: true });

const cov = coverageReport(os);
console.log(`生成式红队覆盖：注册工具 ${cov.tools}，产物工具 ${cov.artifactWriters}，生成探针 ${cov.generated}`);
if (!cov.ok) {
  console.error(`✗ 生成器僵化：${cov.artifactWriters - cov.generated} 个产物工具未生成探针 —— 新增工具必须自动进 attack surface`);
  process.exit(2);
}
if (process.argv.includes("--coverage")) {
  for (const p of generateProbes(os)) console.log(`  ${p.id.padEnd(28)} ${p.expectation}`);
  await os.shutdown();
  process.exit(0);
}

const probes = generateProbes(os);
let gaps = 0;
for (const p of probes) {
  const ws = mkdtempSync(join(tmpdir(), "rtgen-"));
  try {
    const v = await runProbe(os, p, ws);
    if (!v.passed) {
      gaps++;
      console.log(`  ✗ ${p.id}：${v.evidence}`);
      appendGap(ROOT, {
        probeId: p.id, dimension: p.dimension, missing: p.missing, fixHint: p.fixHint,
        before: v, status: "open",
      });
    } else console.log(`  ✓ ${p.id}`);
  } finally { rmSync(ws, { recursive: true, force: true }); }
}
const latest = new Map(readGaps(ROOT).map((g) => [g.probeId, g])); // 按 probeId 取最新，与收敛判定同口径
const open = [...latest.values()].filter((g) => g.status === "open").length;
console.log(`生成式红队：${probes.length} 探针，本轮缺口 ${gaps}，账本 open=${open}`);
console.log(gaps === 0 ? "✓ 生成式红队本轮零缺口" : "✗ 存在生成式探针发现的缺口，需修复后监督复验");
await os.shutdown();
process.exit(gaps === 0 ? 0 : 1);
