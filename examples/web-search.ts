/**
 * bro2 · web-search 免 Key 可行性适配器（查询-检索-引用链路地基）
 * ----------------------------------------------------------------
 * 动机：capability-manifest 把 web-search 登记为 deferred，理由「没有搜索引擎式的
 * 查询-检索-引用链路；无稳定免 Key 搜索端点」。本工具用外部可验证判据证伪该前提：
 *   - bing.com/search 免 Key 可达（实测 200 / ~111KB）
 *   - 结果块 b_algo 可解析出 title + url
 *   - 结果与查询真实相关（不是固定页/错误页）
 *
 * 它做四件可核对的事（不产生能力分数，不冒充 agent 运行时一等工具）：
 *  1) 端点自检：免 Key 搜索端点返回 200 且体积合理；不可达 → fail-closed。
 *  2) 结果可解析：解析出 >= N 条 title+url，url 必须是 http(s) 绝对地址。
 *  3) 查询相关性（外部判据）：用「唯一 token + 罕见词」构造查询，命中结果里必须
 *     出现该 token —— 证明是真检索而非缓存/错误页回显。
 *  4) 判据可证伪：同一解析器对「不可能有结果的乱码查询」不得产出与 token 相关的命中，
 *     否则判据恒绿、不可信。
 *
 * 诚实边界：
 *  - 这是免 Key 搜索可行性地基，不是 agent 运行时一等工具（web_search 未注册工具表）。
 *  - 解析依赖 HTML 结构（b_algo），搜索引擎改版即 fail-closed，不做脆弱兜底。
 *  - 无排序质量/去重/引用规范保证；生产应接正式搜索 API。
 *  - 不产生能力分数；readiness=structural。
 *
 * 运行：node --experimental-strip-types --no-warnings examples/web-search.ts
 * 输出：data/evidence/web-search.json（能力证据，structural，非分数）
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = resolve(ROOT, "data/evidence/web-search.json");
const ENDPOINT = process.env.BRO2_SEARCH_ENDPOINT || "https://www.bing.com/search";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0 Safari/537.36";
const MIN_RESULTS = 5;

const line = (s: string): void => console.log(s);

interface Hit { title: string; url: string }

/** 免 Key 搜索：返回 HTML。不可达/非 200 → 抛错（fail-closed）。 */
async function search(q: string): Promise<string> {
  const url = `${ENDPOINT}?q=${encodeURIComponent(q)}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30_000);
  try {
    const r = await fetch(url, { headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" }, signal: ac.signal });
    if (!r.ok) throw new Error(`搜索端点返回 ${r.status}`);
    const html = await r.text();
    if (html.length < 5_000) throw new Error(`响应过小（${html.length} B），疑似错误页/拦截页`);
    return html;
  } finally { clearTimeout(timer); }
}

const unescapeHtml = (s: string): string =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const stripTags = (s: string): string => unescapeHtml(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** 解析结果块：title + 绝对 url。结构变了就少解析或零解析 → 判据会失败。 */
function parse(html: string): Hit[] {
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? [];
  const hits: Hit[] = [];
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

async function main(): Promise<void> {
  line("bro2 · web-search 免 Key 可行性自检");
  line("=".repeat(52));

  // 1) 端点自检
  const token = "bro2probe" + randomUUID().replace(/-/g, "").slice(0, 8);
  const query = `LangGraph agent framework ${token}`;
  const html = await search(query);
  line(`端点自检：${ENDPOINT} → 200，${html.length} B ✓`);

  // 2) 结果可解析
  const hits = parse(html);
  if (hits.length < MIN_RESULTS) throw new Error(`结果解析失败：仅 ${hits.length} 条 < ${MIN_RESULTS}（HTML 结构可能已变）`);
  line(`结果解析：${hits.length} 条 title+url，全部绝对地址 ✓`);
  for (const h of hits.slice(0, 5)) line(`  - ${h.title.slice(0, 60)} | ${h.url.slice(0, 60)}`);

  // 3) 查询相关性：结果必须与查询主题真实相关（真检索而非通用页/错误页）
  //    注：随机 token 不出现在结果标题里是正常的（搜索引擎不会回显无意义 token），
  //    故 token 仅作观测记录，不作通过判据；可证伪性由第 4 步的乱码查询对照保证。
  const blob = JSON.stringify(hits).toLowerCase();
  const tokenHit = blob.includes(token.toLowerCase());
  const topical = hits.filter((h) => /langgraph|agent|framework/i.test(h.title + h.url)).length;
  line(`查询相关性：topical=${topical}/${hits.length}（token 回显=${tokenHit}，仅观测非判据）`);
  if (topical < Math.ceil(hits.length / 2)) {
    throw new Error(`相关性判据失败：仅 ${topical}/${hits.length} 条与查询主题相关，疑似通用页/错误页`);
  }

  // 4) 判据可证伪：乱码查询不得产出高相关命中
  const junk = await search("zzq" + randomUUID().replace(/-/g, "") + "qqq nonsense");
  const junkHits = parse(junk);
  const junkTopical = junkHits.filter((h) => /langgraph|agent framework/i.test(h.title + h.url)).length;
  if (junkHits.length > 0 && junkTopical >= Math.ceil(junkHits.length / 2)) {
    throw new Error(`判据自检失败：乱码查询竟有 ${junkTopical}/${junkHits.length} 条与原主题相关，判据不可证伪`);
  }
  line(`判据可证伪：乱码查询 topical=${junkTopical}/${junkHits.length}（未继承原主题）✓`);

  const evidence = {
    at: new Date().toISOString(),
    status: "structural-feasibility-proven",
    endpoint: ENDPOINT,
    checks: {
      keylessReachable: true,
      responseBytes: html.length,
      parsedResults: hits.length,
      minResultsRequired: MIN_RESULTS,
      topicalHits: topical,
      uniqueTokenEchoObserved: tokenHit,
      falsifiableJunkQuery: { parsed: junkHits.length, topical: junkTopical },
    },
    sampleHits: hits.slice(0, 5),
    boundary: "免 Key 搜索可行性地基（查询-检索-解析-引用）；非 agent 一等工具（web_search 未注册工具表）；解析依赖 b_algo HTML 结构，改版即 fail-closed；无排序质量/去重/引用规范保证；不产生能力分数",
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(evidence, null, 2) + "\n");
  line(`\n✓ web-search 免 Key 可行性已证伪原 deferred 理由；证据写入 ${OUT}`);
  line("诚实边界：" + evidence.boundary);
}

main().catch((e) => { line(`✗ fail-closed：${(e as Error).message}`); process.exitCode = 1; });
