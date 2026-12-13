/**
 * 无人值守对抗循环：探测 → 归因 → （人工/外部修复）→ 监督复验 → 再探测，
 * 直到连续 PATIENCE 轮零新增缺口且所有 open 缺口都已 fixed。
 * 用法：node --experimental-strip-types --no-warnings examples/adversary-loop.ts [--max 20]
 */
import { createAgentOS } from "../src/index.ts";
import { readGaps, adversaryLedgerPath } from "../src/rsi/adversary.ts";
import type { Gap } from "../src/rsi/adversary.ts";
import { runAdversaryRound, superviseOpen, PROBES } from "./adversary.ts";

const ROOT = process.cwd();
const PATIENCE = 2;

function state(): { open: number; fixed: number; total: number } {
  const all = readGaps(ROOT);
  const latest = new Map<string, Gap>();
  for (const g of all) latest.set(g.probeId, g);
  const s = [...latest.values()];
  return { open: s.filter((g) => g.status === "open").length, fixed: s.filter((g) => g.status === "fixed").length, total: s.length };
}

async function main(): Promise<void> {
  const idx = process.argv.indexOf("--max");
  const max = Number(idx >= 0 ? process.argv[idx + 1] : 20);
  const os = createAgentOS({ root: ROOT, plugins: [], evolvedState: false, mockScript: [], autoApprove: true });
  let quiet = 0;
  let round = 0;
  console.log(`对抗循环启动：账本 ${adversaryLedgerPath(ROOT)}，目标=连续 ${PATIENCE} 轮零缺口且 open=0`);
  for (round = 1; round <= max; round += 1) {
    // 先监督复验遗留 open 缺口
    const fixed = await superviseOpen(os, PROBES);
    if (fixed.length) console.log(`  轮#${round} 监督复验 ${fixed.length} 项：${fixed.map((g) => `${g.probeId}=${g.status}`).join(", ")}`);
    // 再发起新探测
    const report = await runAdversaryRound(os, round, PROBES);
    const st = state();
    console.log(`  轮#${round} 探测 ${report.probed} 项 / 新缺口 ${report.gaps.length} / open=${st.open} fixed=${st.fixed}`);
    for (const g of report.gaps) console.log(`    ✗ ${g.probeId}: ${g.missing} → ${g.fixHint}`);
    if (report.gaps.length === 0 && st.open === 0) quiet += 1;
    else quiet = 0;
    if (quiet >= PATIENCE) { console.log(`  收敛：连续 ${quiet} 轮零缺口，对抗 agent 与内核均未发现新问题。`); break; }
  }
  const st = state();
  console.log(`对抗循环结束：${round - 1} 轮，最终 open=${st.open} fixed=${st.fixed} 总缺口=${st.total}`);
  await os.shutdown();
}

await main();
