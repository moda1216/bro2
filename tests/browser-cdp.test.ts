/**
 * browser-control 网页级 CDP 地基适配器契约测试（tests/ 不计源码预算）。
 * 不每次起 chromium（CI 未必有、且慢）；只校验：
 *  1) 证据文件含全部外部判据字段且取值为已验证事实（非占位）；
 *  2) 边界诚实标注：不冒充 OS 级 computer-use、不冒充一等工具、不产生能力分数；
 *  3) 适配器源码含 fail-closed 与三项外部判据，防将来被改成恒绿假证据。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const ev = JSON.parse(readFileSync(resolve(ROOT, "data/evidence/browser-cdp.json"), "utf8")) as Record<string, unknown>;
const src = readFileSync(resolve(ROOT, "examples/browser-cdp.ts"), "utf8");

test("browser-cdp 证据含全部外部判据且为已验证事实", () => {
  assert.equal(ev.status, "structural-feasibility-proven");
  const c = ev.checks as Record<string, unknown>;
  assert.equal(c.chromiumPresent, true);
  assert.equal(c.globalWebSocket, true);
  assert.equal(c.cdpEvalEqualsTwo, true, "CDP 求值必须等于 2（外部判据）");
  assert.match(String(c.pageContextTokenEcho), /^BROWSER-[0-9a-f]{8}$/, "页面 token 回读必须是唯一运行时值");
  assert.ok(Number(c.screenshotPngBytes) > 100, "截图必须有真实字节");
});

test("证据边界诚实：不冒充 OS 级 computer-use / 一等工具 / 能力分数", () => {
  const b = String(ev.boundary);
  assert.match(b, /非 OS 级/);
  assert.match(b, /非 agent 一等工具/);
  assert.match(b, /不产生能力分数/);
});

test("适配器源码含 fail-closed 与三项外部判据（防恒绿假证据）", () => {
  assert.match(src, /fail-closed/, "必须显式 fail-closed");
  assert.match(src, /1\+1/, "必须含 CDP 求值判据");
  assert.match(src, /document\.title/, "必须含页面上下文回读判据");
  assert.match(src, /captureScreenshot/, "必须含截图产物判据");
  assert.match(src, /pngMagic/, "必须含 PNG 魔数校验");
  assert.match(src, /process\.exitCode = 1/, "失败必须非零退出");
});
