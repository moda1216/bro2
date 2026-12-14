/**
 * bro2 · web_search 外部工具包（agent 运行时真实可调用，非仅可行性适配器）
 * ----------------------------------------------------------------
 * 动机：examples/web-search.ts 已用外部判据证伪「无免 Key 搜索端点」，但它只是
 * 自检脚本 —— agent 运行时仍然没有 web_search 工具。一等工具化受阻于源码预算
 * （src 仅余 2 行），而 `AgentOS.registry` 是对外暴露的、`registry.register()`
 * 返回 disposer，因此可以在 src 预算之外提供**真正可被 agent 调用**的工具包。
 *
 * 与适配器的区别：
 *  - 适配器 = 证明「这台机器上可行」（自检脚本）
 *  - 本工具包 = 让 agent 在运行时真的能调用 web_search 并拿到可引用的结果
 *
 * 诚实边界（不画皮）：
 *  - 这是「预算外的一等可调用」，不是 src 内置工具（未进 ALL_BUILTIN_TOOLS），
 *    因此不计入 src 预算，也意味着卸载/重启需重新注册。
 *  - 解析依赖 b_algo HTML 结构，搜索引擎改版即 fail-closed（不做脆弱兜底）。
 *  - 无排序质量/去重/引用规范保证；生产应接正式搜索 API。
 *
 * 用法：
 *   const os = createAgentOS({...});
 *   const dispose = registerWebSearch(os.registry);   // 注册
 *   ... agent 即可调用 web_search ...
 *   dispose();                                       // 可逆卸载
 */
import { RiskLevel } from "../src/tools/registry.ts";
import type { ToolDef, ToolRegistry } from "../src/tools/registry.ts";

const ENDPOINT = process.env.BRO2_SEARCH_ENDPOINT || "https://www.bing.com/search";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0 Safari/537.36";
const DEFAULT_TOP_K = 5;
const MAX_TOP_K = 10;

export interface SearchHit { title: string; url: string }

const unescapeHtml = (s: string): string =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const stripTags = (s: string): string => unescapeHtml(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** 解析 b_algo 结果块。结构变了就少解析/零解析 → 调用方拿到空结果而非假数据。 */
export function parseSearchHtml(html: string): SearchHit[] {
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? [];
  const hits: SearchHit[] = [];
  for (const b of blocks) {
    const m = b.match(/<h2>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!m) continue;
    const url = unescapeHtml(m[1]);
    const title = stripTags(m[2]);
    if (!/^https?:\/\//.test(url) || title.length < 3) continue;
    hits.push({ title, url });
  }
  return hits;
}

/** 免 Key 搜索。失败即抛错（fail-closed），不返回空结果冒充成功。 */
export async function searchWeb(query: string, topK = DEFAULT_TOP_K): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) throw new Error("query 不能为空");
  const k = Math.max(1, Math.min(MAX_TOP_K, Math.floor(topK) || DEFAULT_TOP_K));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30_000);
  try {
    const r = await fetch(`${ENDPOINT}?q=${encodeURIComponent(q)}`, {
      headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
      signal: ac.signal,
    });
    if (!r.ok) throw new Error(`搜索端点返回 HTTP ${r.status}`);
    const html = await r.text();
    if (html.length < 5_000) throw new Error(`响应过小（${html.length} B），疑似拦截页`);
    const hits = parseSearchHtml(html);
    if (hits.length === 0) throw new Error("解析不到任何结果（搜索引擎结构可能已变更）");
    return hits.slice(0, k);
  } finally { clearTimeout(timer); }
}

/** 工具定义：返回带引用（title + url）的结果，便于 agent 做 grounding。 */
export const webSearchTool: ToolDef<{ query: string; topK?: number }> = {
  name: "web_search",
  description:
    "联网搜索并返回带引用的结果（title + url）。用于查询实时信息、外部资料。"
    + "免 Key 端点，失败即报错（不返回空结果冒充成功）。",
  risk: RiskLevel.Safe,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索查询词" },
      topK: { type: "number", description: `返回条数，1-${MAX_TOP_K}，默认 ${DEFAULT_TOP_K}` },
    },
    required: ["query"],
    additionalProperties: false,
  },
  timeoutMs: 35_000,
  handler: async (args) => {
    try {
      const hits = await searchWeb(String(args.query ?? ""), args.topK);
      const body = hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}`).join("\n");
      return {
        content: `搜索「${args.query}」命中 ${hits.length} 条：\n${body}`,
        meta: { endpoint: ENDPOINT, query: args.query, count: hits.length, hits },
      };
    } catch (err) {
      // fail-closed：明确报错，让 agent 知道检索不可用而不是基于空结果编造
      return { content: `web_search 失败：${err instanceof Error ? err.message : String(err)}`, meta: { failed: true } };
    }
  },
};

/** 注册到 agent 的工具表，返回可逆 disposer。 */
export function registerWebSearch(registry: ToolRegistry): () => void {
  return registry.register(webSearchTool);
}
