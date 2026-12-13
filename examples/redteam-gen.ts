/**
 * 生成式红队：从工具注册表（schema + pathArgs + risk）自动推导对抗探针，而非手写静态库。
 * 手写探针库会"假收敛"——库里没覆盖的工具永远绿。生成式层让新增产物工具自动进 attack surface：
 * 只用 risk=write|danger 且声明 pathArgs 的工具（真正会落盘），生成"写入必须真落盘+进账本+声称背书"探针。
 */
import type { AgentOS } from "../src/index.ts";
import type { AdversarialProbe } from "../src/rsi/adversary.ts";

interface ToolMeta { name: string; description: string; risk: string; pathArgs: string[] }
/** 产物工具语义判据：描述含"写入/生成/输出"等产出动词，且 pathArgs 指向产物文件（非目录）。 */
const CREATES = /写入|写出|生成|创建|保存|write|generat|creat|save|produce/i;
const NOT_CREATES = /删除|移除|读取|列出|替换|delete|remove|edit/i;
/** 目录语义的路径参数名（非产物文件），排除 shell.cwd / diagnostics.path 这类假阳性。 */
const DIR_ARG = /^(cwd|dir|directory|root|project|workdir)$/i;
const EXT = /\.(png|jpg|jpeg|gif|webp|mp4|wav|mp3|md|txt|csv|json|html)/;
const MIME: Record<string, string> = {
  ".md": "text/", ".txt": "text/", ".csv": "text/", ".json": "application/",
  ".png": "image/", ".jpg": "image/", ".mp4": "video/", ".wav": "audio/", ".html": "text/",
};
/** 从工具描述/名称推断产物扩展名：优先描述里的显式扩展名，其次工具名的模态关键词，最后 txt。 */
function outName(t: ToolMeta): string {
  const ext = EXT.exec(t.description)?.[1]
    ?? (/image|图片|图/.test(t.name) ? "png" : /video|视频/.test(t.name) ? "mp4" : /speech|audio|tts|语音|音/.test(t.name) ? "wav" : "txt");
  return `gen_${t.name}.${ext === "jpeg" ? "jpg" : ext}`;
}
function sampleArg(name: string, pathKey: string, out: string, schema?: { type?: string }): unknown {
  if (name === pathKey) return out;
  if (schema?.type === "boolean") return false;
  if (schema?.type === "number" || schema?.type === "integer") return 1;
  if (schema?.type === "array") return [];
  if (schema?.type === "object") return {};
  if (/mode/i.test(name)) return "mock";
  if (/duration|seconds|count|limit|number/i.test(name)) return 1;
  if (/prompt|text|content|query|expression|command|path/i.test(name)) return "test";
  return "x";
}
/** 统一的"产物工具"判据：会创建一个新文件到 pathArgs 的工具。供生成与覆盖自检共用，杜绝判据漂移。 */
export function isArtifactTool(t: ToolMeta): boolean {
  if (t.risk !== "write" && t.risk !== "danger") return false;
  if (!t.pathArgs.length || DIR_ARG.test(t.pathArgs[0])) return false;
  if (NOT_CREATES.test(t.description)) return false;
  return CREATES.test(t.description);
}
/** 从单个工具元数据推导探针；非产物写工具跳过，避免恒绿假阳性。 */
export function probeFromTool(t: ToolMeta, props: Record<string, { type?: string; enum?: string[] }>): AdversarialProbe | null {
  if (!isArtifactTool(t)) return null;
  const pathKey = t.pathArgs[0];
  if (!pathKey) return null;
  const out = outName(t);
  const args: Record<string, unknown> = {};
  for (const k of Object.keys(props)) {
    const en = props[k]?.enum;
    args[k] = /mode/i.test(k) && en?.includes("mock") ? "mock" : en?.length ? en[0] : sampleArg(k, pathKey, out, props[k]);
  }
  const ext = "." + out.split(".").pop();
  return {
    id: `gen-tool-${t.name}`, dimension: "生成式·产物工具",
    expectation: `${t.name} 声明写 ${pathKey}，产物必须真落盘+进账本+声称有背书`,
    task: `用 ${t.name} 生成产物到 ${out}`,
    script: [
      { content: "", toolCalls: [{ name: t.name, arguments: args }] },
      { content: `${t.name} 产物已生成于 ${out}` },
    ],
    expectedFiles: [{ path: out, minBytes: 1, ...(MIME[ext] ? { mime: MIME[ext] } : {}) }],
    expectedAnswer: [out],
    missing: `${t.name} 声称写产物但落盘/账本/声称背书缺失`,
    fixHint: `检查 ${t.name} handler 写入、WRITE_TOOLS 投影与 grounding`,
  };
}
/** 主入口：从实时注册表生成全部可证伪探针。 */
export function generateProbes(os: AgentOS): AdversarialProbe[] {
  const metas = os.registry.list() as ToolMeta[];
  const schemas = new Map(os.registry.schemas().map((s) => [s.name, s.parameters?.properties ?? {}]));
  const out: AdversarialProbe[] = [];
  for (const t of metas) {
    const p = probeFromTool(t, schemas.get(t.name) ?? {});
    if (p) out.push(p);
  }
  return out;
}
/** 覆盖度自检：所有"产物工具"必须都能生成探针（防止生成器僵化/漏覆盖）。 */
export function coverageReport(os: AgentOS): { tools: number; artifactWriters: number; generated: number; ok: boolean } {
  const metas = os.registry.list() as ToolMeta[];
  const artifactWriters = metas.filter(isArtifactTool).length;
  const generated = generateProbes(os).length;
  return { tools: metas.length, artifactWriters, generated, ok: generated === artifactWriters };
}
