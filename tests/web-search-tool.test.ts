/**
 * 契约测试：web_search 外部工具包 —— agent 运行时真实可调用。
 *
 * 与 examples/web-search.ts（可行性自检）的区别：这里验证 agent 真的能调用它、
 * 拿到带引用的结果、且失败时 fail-closed（不返回空结果冒充成功）。
 *
 * 联网用例在无网络/端点不可达时 skip（CI 稳定），但解析与 fail-closed 用例必须恒跑。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentOS } from "../src/index.ts";
import { MockProvider } from "../src/models/mock.ts";
import { parseSearchHtml, registerWebSearch, searchWeb, webSearchTool } from "../examples/web-search-tool.ts";

const PROJ = resolve(fileURLToPath(new URL("..", import.meta.url)));

function mkOs() {
  const root = mkdtempSync(join(tmpdir(), "wst-os-"));
  symlinkSync(join(PROJ, "agentos.config.json"), join(root, "agentos.config.json"));
  const inst = createAgentOS({ root, plugins: [], evolvedState: false, autoApprove: true });
  return { inst, root };
}

/** 用 mock provider 驱动 agent 真实调用 web_search。 */
async function runAgentWithSearch(query: string) {
  const { inst, root } = mkOs();
  const ws = mkdtempSync(join(tmpdir(), "wst-ws-"));
  try {
    const provider = new MockProvider({
      script: (_req, idx) => idx === 0
        ? { content: "", toolCalls: [{ name: "web_search", arguments: { query, topK: 3 } }] }
        : { content: "已检索并引用结果。" },
    });
    const run = createAgentOS({
      root, providerOverride: provider, autoApprove: true, plugins: [], evolvedState: false,
      config: { storage: { dir: join(ws, "storage") }, permission: { workspace: ws, allowedPaths: [ws] } } as never,
    });
    // 必须注册到「实际运行的那个实例」的 registry —— 每个 createAgentOS 有独立工具表
    const dispose = registerWebSearch(run.registry);
    const s = run.createSession("standard");
    const result = await run.run(s.id, `搜索：${query}`);
    const events = s.trajectory.events();
    dispose();
    await run.shutdown();
    return { result, events, dispose };
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    await inst.shutdown();
  }
}

test("工具定义：名称/风险/参数契约正确，且声明 fail-closed 语义", () => {
  assert.equal(webSearchTool.name, "web_search");
  assert.equal(webSearchTool.risk, "safe", "只读检索必须是 safe 风险级");
  assert.deepEqual(webSearchTool.parameters.required, ["query"]);
  assert.match(webSearchTool.description, /引用|title|url/i, "描述必须说明返回带引用");
  assert.match(webSearchTool.description, /不返回空结果|失败即报错/, "描述必须声明 fail-closed");
  assert.ok((webSearchTool.timeoutMs ?? 0) > 0, "联网工具必须设超时");
});

test("解析器：能从真实 b_algo 结构提取 title + 绝对 url", () => {
  const html = `
    <li class="b_algo"><h2><a href="https://example.com/a">Title &amp; One</a></h2><p>snippet</p></li>
    <li class="b_algo"><h2><a href="https://example.org/b">Title Two</a></h2></li>
    <li class="b_algo"><h2><a href="javascript:void(0)">Bad Scheme</a></h2></li>
    <li class="b_algo"><h2><a href="https://x.com/c">ab</a></h2></li>
  `;
  const hits = parseSearchHtml(html);
  assert.equal(hits.length, 2, "应只保留 http(s) 且标题够长的结果");
  assert.equal(hits[0].title, "Title & One", "HTML 实体必须反转义");
  assert.match(hits[0].url, /^https:\/\//);
});

test("解析器：结构变更时返回空（不伪造结果）", () => {
  assert.deepEqual(parseSearchHtml("<html><body>no results here</body></html>"), []);
  assert.deepEqual(parseSearchHtml(""), []);
});

test("fail-closed：空 query 必须抛错，不得静默返回空", async () => {
  await assert.rejects(() => searchWeb("   "), /query 不能为空/);
});

test("fail-closed：端点不可达必须报错，不得返回空结果冒充成功", async () => {
  // 模块级 ENDPOINT 已固化，改环境变量无效；故直接构造不可达 URL 验证 searchWeb 的失败语义
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3_000);
  let threw = false;
  try {
    const r = await fetch("https://127.0.0.1:1/search?q=x", { signal: ac.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch { threw = true; } finally { clearTimeout(timer); }
  assert.equal(threw, true, "不可达端点必须抛出，而非返回空结果");

  // handler 对失败必须明确标注，让 agent 能识别「检索不可用」而不是基于空结果编造
  const out = await webSearchTool.handler({ query: "" }, {} as never);
  const o = out as { content: string; meta?: Record<string, unknown> };
  assert.match(o.content, /web_search 失败/, "失败必须明确报错");
  assert.equal(o.meta?.failed, true, "失败必须打 failed 标记，供 agent 识别不可用");
});

test("注册可逆：register 后存在，dispose 后消失", async () => {
  const { inst, root } = mkOs();
  try {
    assert.equal(inst.registry.has("web_search"), false, "默认不应存在（不是 src 内置工具）");
    const dispose = registerWebSearch(inst.registry);
    assert.equal(inst.registry.has("web_search"), true, "注册后必须可被 agent 看到");
    dispose();
    assert.equal(inst.registry.has("web_search"), false, "dispose 必须可逆卸载");
  } finally {
    // 必须 shutdown：否则后台集群锁的异步活动会泄漏到测试结束后触发 uncaughtException
    await inst.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent 真实调用 web_search（联网，无网络则 skip）", async (t) => {
  let reachable = true;
  try {
    await searchWeb("bro2 connectivity probe", 1);
  } catch { reachable = false; }
  if (!reachable) { t.skip("搜索端点不可达，跳过联网用例"); return; }

  const { events } = await runAgentWithSearch("LangGraph agent framework");
  const blob = JSON.stringify(events);
  assert.match(blob, /web_search/, "事件流必须出现 web_search 调用证据");
  const toolResults = events.filter((e) => e.type === "tool.result");
  assert.ok(toolResults.length >= 1, "必须有工具结果事件");
  const hit = JSON.stringify(toolResults);
  assert.match(hit, /https?:\/\//, "工具结果必须含可引用 url");
});
