/**
 * v2.49.0 · Agent 行为契约（t08/t09 行为缺口的 harness 层修复）
 *
 * 背景：v2.48.0 live eval 的 t08（步数 7>6）与 t09（漏调 automation_list）是
 * 真实 agent 行为缺口，不是判据缺陷。t08 根因：行为约束"完成后更新计划状态"
 * 鼓励模型把步数耗在反复 todo_write 上；t09 根因：automation_add 返回值已含
 * 状态、模型误以为"已确认"，缺"副作用后确认"的工具契约。
 *
 * 本测试把两处通用行为约束固化为可证伪的结构不变量：
 *   - 计划只列一次、不在收尾前反复更新（对 t08 类规划开销通用有效）
 *   - 副作用工具执行后先确认再收尾（对 t09 类副作用确认通用有效）
 *   - automation_add / todo_write 的 description 与行为约束一致
 *
 * 诚实边界：这里是 harness 提示词层的结构性证据（改坏必红），不是"模型一定照做"
 * 的证明——模型是否真的减少规划/补确认，由 live 复验提供行为证据。两层证据分开。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");

const builder = read("src/context/builder.ts");
const cognition = read("src/tools/builtins/cognition.ts");
const orchestration = read("src/tools/builtins/orchestration.ts");

test("行为约束：计划只列一次，不在收尾前反复更新 todo（t08 通用修复）", () => {
  assert.match(
    builder,
    /列一次计划[^\n]*不要在收尾前反复更新 todo/,
    "必须存在『一次列计划、收尾前不反复更新』的通用约束，否则规划开销缺口会回归",
  );
});

test("行为约束：副作用工具执行后先确认再收尾（t09 通用修复）", () => {
  assert.match(
    builder,
    /副作用工具[^\n]*确认结果[^\n]*再收尾/,
    "必须存在『副作用后先确认』的通用约束，否则漏确认缺口会回归",
  );
});

test("工具契约：todo_write description 强调一次列全、避免反复更新", () => {
  assert.match(cognition, /一次列全[^\n]*不要逐步重写状态/, "todo_write 描述必须与行为约束一致");
});

test("工具契约：automation_add description 要求创建后调 automation_list 确认", () => {
  assert.match(orchestration, /创建后应调用 automation_list 列出确认已登记/, "副作用确认契约必须落到工具描述");
});

test("通用性护栏：行为约束不出现 t08/t09 或评测专有 token（防任务特化画皮）", () => {
  // 契约必须对"所有任务"合理，不能写死评测任务 id 或判据 token 来骗过特定用例
  const contractSrc = builder + cognition + orchestration;
  assert.doesNotMatch(contractSrc, /\bt08\b|\bt09\b/, "行为约束不得出现评测任务 id");
  assert.doesNotMatch(contractSrc, /RESULT-7|VERIFY-42|PROOF-42/, "行为约束不得出现判据 token");
});

test("改坏必红：还原旧的『完成后更新计划状态』措辞会被拦截", () => {
  // 用当前文本构造一个"回退到鼓励反复更新"的坏版本，确认断言确实能区分
  const bad = builder.replace(
    /列一次计划[^\n]*不要在收尾前反复更新 todo/,
    "先用 todo_write 拆解；完成后更新计划状态。",
  );
  assert.notEqual(bad, builder, "替换必须生效（否则测试无意义）");
  assert.doesNotMatch(bad, /列一次计划[^\n]*不要在收尾前反复更新 todo/, "坏版本必须被断言拒绝");
});
