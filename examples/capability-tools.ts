/**
 * bro2 · 外部工具包统一入口（预算外的一等可调用）
 * ----------------------------------------------------------------
 * 三个能力（联网搜索 / 语音转写 / 浏览器控制）在 v2.44–v2.45 被证伪「环境不具备」，
 * v2.47 做成 agent 运行时真实可调用的工具。它们不进 src（源码预算仅余 2 行），
 * 而是通过对外暴露的 `AgentOS.registry` 注册，因此属于「预算外的一等可调用」。
 *
 * 用法：
 *   const os = createAgentOS({...});
 *   const dispose = registerCapabilityTools(os.registry);   // 一次注册全部
 *   ... agent 即可调用 web_search / audio_transcribe / browser_control ...
 *   dispose();                                              // 可逆卸载 + 关闭浏览器会话
 *
 * 或按需单独注册：
 *   registerWebSearch(os.registry);
 *   registerAudioTranscribe(os.registry);
 *   registerBrowserControl(os.registry);
 *
 * 诚实边界：三者在 capability-manifest 中均为 readiness=structural，不产生能力分数；
 * 依赖外部资源（搜索端点 / Python+faster-whisper / 本机 chromium），缺任一即 fail-closed。
 */
import { registerWebSearch, webSearchTool } from "./web-search-tool.ts";
import { registerAudioTranscribe, audioTranscribeTool } from "./audio-transcribe-tool.ts";
import { registerBrowserControl, browserControlTool } from "./browser-control-tool.ts";
import type { ToolRegistry } from "../src/tools/registry.ts";

export const CAPABILITY_TOOLS = [webSearchTool, audioTranscribeTool, browserControlTool] as const;

/** 注册全部三个工具包，返回可逆 disposer（卸载时同时回收浏览器会话）。 */
export function registerCapabilityTools(registry: ToolRegistry): () => void {
  const disposers = [
    registerWebSearch(registry),
    registerAudioTranscribe(registry),
    registerBrowserControl(registry),
  ];
  return () => { for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } } };
}

export { registerWebSearch, registerAudioTranscribe, registerBrowserControl };
