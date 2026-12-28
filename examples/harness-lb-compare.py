#!/usr/bin/env python3
"""Harness Leaderboard 横向对比执行器（题目对齐 · 弱模型 · 双臂对照）

参考 Hugging Face Harness Leaderboard (v0.1.24, Joel Niklaus) 的方法论：
同一任务集 + 同一官方判分器 + 3 次尝试，比较不同 harness 的 resolve rate。
本脚本把 bro2 作为一个 harness 放进该坐标系，但评测模型允许比榜单更弱
（kilo 匿名端点 upstage/solar-mini-4-5-free），因此：
  - 绝对分数仅作 positioning-only 位次定位（模型不同，禁止宣称同模型 Δ）
  - 同模型 bro2 vs minimal 的 Δ 才是模型无关的 harness 增益，可与榜单
    「同模型跨 harness 效应量 / 重跑噪声」对照。

任务集：榜单 TB2.1 87 题与本地已缓存 wrapper 镜像的交集 7 题
（adaptive-rejection-sampler, bn-fit-modify, break-filter-js-from-html,
 build-cython-ext, cancel-async-tasks, constraints-scheduling,
 modernize-scientific-stack），难度跨度 0.386–0.914（榜单跨所有 harness/model）。

用法：
  python3 examples/harness-lb-compare.py --smoke          # 1 题 × 1 trial 冒烟
  python3 examples/harness-lb-compare.py --arm bro2       # 7 题 × 3 次
  python3 examples/harness-lb-compare.py --arm minimal
  python3 examples/harness-lb-compare.py --status
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import time
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = "/tmp/tb21-batch-cache"
LOGDIR = "/tmp/harness-lb-logs"
OUTDIR = os.path.join(ROOT, "data/bench/external/harness-lb-compare")
RESULTS = os.path.join(OUTDIR, "trials.jsonl")

PROVIDER = "kilo"
MODEL = "upstage/solar-mini-4-5-free"  # 弱模型；榜单用 DeepSeek-V4.1-Flash / GLM-5.3-Flash 等
KILO_BASE = "https://api.kilo.ai/api/gateway/v1"
# 基础设施对齐：本地 pypi.org 单请求 >12s（bn-fit-modify 反复 pip install 卡满 65min），
# 统一双臂注入国内 PyPI 镜像仅加速依赖安装，不改任务/判分器/模型行为
PIP_MIRROR = "https://mirrors.aliyun.com/pypi/simple"
# 外部策略 A/B 入口（AGENTOS_POLICY / AGENTOS_BUDGET_ADVISORY_RATIO 由 bro2 白名单解析）
POLICY = json.loads(os.environ["HLB_POLICY"]) if os.environ.get("HLB_POLICY") else {}
ADVISORY = float(os.environ["HLB_BUDGET_ADVISORY"]) if os.environ.get("HLB_BUDGET_ADVISORY") else None
TAG = os.environ.get("HLB_TAG", "")
BUDGET = {"maxTokens": 240000, "maxSeconds": 3600, "maxSteps": 60}
REPEAT = 3
MIN_GAP = 2.0          # trial 层全局节流（kilo 免费账户限流）
RETRY_BASE = 8.0
RETRY_CAP = 60.0
MAX_RETRIES = 3

# 榜单 TB2.1 与本地缓存镜像的交集（7 题，均有 .sound 判别力 gate）
TASKS = [
    "adaptive-rejection-sampler",
    "bn-fit-modify",
    "break-filter-js-from-html",
    "build-cython-ext",
    "cancel-async-tasks",
    "constraints-scheduling",
    "modernize-scientific-stack",
]

_last_call = 0.0


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def throttle() -> None:
    global _last_call
    gap = time.time() - _last_call
    if gap < MIN_GAP:
        time.sleep(MIN_GAP - gap + random.uniform(0, 0.4))
    _last_call = time.time()


def run(cmd: list[str], timeout: int = 600) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, errors="replace")
    except subprocess.TimeoutExpired as e:
        return subprocess.CompletedProcess(cmd, 124, "", f"timeout after {timeout}s ({e})")


def image_ok(tag: str) -> bool:
    return run(["docker", "image", "inspect", tag], timeout=30).returncode == 0


def load_done(arm: str) -> set[tuple[str, int]]:
    if not os.path.exists(RESULTS):
        return set()
    out = set()
    for line in open(RESULTS, errors="replace"):
        if not line.strip():
            continue
        try:
            r = json.loads(line)
        except Exception:
            continue
        if (r.get("arm") == arm and r.get("tag", "") == TAG
                and r.get("task") in TASKS and r.get("status") == "ok"):
            out.add((r["task"], int(r["repeat"])))
    return out


def append_result(row: dict) -> None:
    import fcntl
    os.makedirs(OUTDIR, exist_ok=True)
    with open(RESULTS, "a", encoding="utf-8") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
            f.flush()
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)


def start_container(task: str, repeat: int, arm: str) -> str | None:
    tag = f"bro2-tb21:{task}"
    cid = f"hlb-{arm}-{task}-r{repeat}"
    run(["docker", "rm", "-f", cid], timeout=60)
    instr = os.path.join(CACHE, task, "instruction.md")
    cp = run(["docker", "run", "-d", "--name", cid,
              "-e", f"PIP_INDEX_URL={PIP_MIRROR}", "-e", "PIP_TIMEOUT=15", "-e", "PIP_RETRIES=1",
              "-v", f"{instr}:/app/instruction.md:ro", tag, "sleep", "4200"], timeout=120)
    if cp.returncode != 0:
        print(f"  container-start-fail: {cp.stderr[-200:]}", flush=True)
        return None
    # 容器内仅覆盖 kilo 模型（不写仓库配置）；同步预算档位
    patch = (
        "import json;p='/bro2/agentos.config.json';d=json.load(open(p));"
        f"d['model']['providers']['kilo']['model']='{MODEL}';"
        "d['permission']['allowedPaths']=['/app','/bro2/data/workspace','/bro2/data/scratch'];"
        f"d['budget'].update({json.dumps(BUDGET)});"
        + (f"d['policy']={{**d.get('policy',{{}}),**{json.dumps(POLICY)}}};" if POLICY else "")
        + (f"d['budget']['budgetAdvisoryRatio']={ADVISORY};" if ADVISORY is not None else "")
        + "json.dump(d,open(p,'w'),indent=2)"
    )
    cp = run(["docker", "exec", cid, "python3", "-c", patch], timeout=60)
    if cp.returncode != 0:
        run(["docker", "rm", "-f", cid], timeout=60)
        print(f"  config-patch-fail: {cp.stderr[-200:]}", flush=True)
        return None
    pipconf = f"[global]\nindex-url = {PIP_MIRROR}\ntimeout = 15\nretries = 1\n"
    run(["docker", "exec", cid, "bash", "-lc", f"printf '%s' '{pipconf}' >/etc/pip.conf"], timeout=30)
    return cid


def verify_in_container(cid: str, timeout: int = 900) -> tuple[int, str]:
    cp = run(["docker", "exec", cid, "bash", "-lc",
              "cd /app && python3 -m pytest /tests/test_outputs.py -q >/tmp/v.out 2>&1; echo $?"],
             timeout=timeout)
    if "timeout" in (cp.stderr or ""):
        return 0, "verifier-timeout"
    lines = [l for l in cp.stdout.strip().splitlines() if l.strip()]
    rc = lines[-1] if lines else "1"
    return (1 if rc == "0" else 0), f"rc={rc}"


def cleanup_orphans(cid: str) -> None:
    run(["docker", "exec", cid, "bash", "-lc",
         "for p in $(ls /proc | grep -E '^[0-9]+$'); do "
         "[ \"$p\" = 1 ] && continue; "
         "cmd=$(tr '\\0' ' ' </proc/$p/cmdline 2>/dev/null); "
         "case \"$cmd\" in *Rscript*|*/usr/lib/R/*|*python*test_outputs*) kill -9 $p 2>/dev/null;; esac; "
         "done; true"], timeout=60)


def parse_trace(logf: str) -> dict:
    """从 bro2 CLI 结果行解析停止行为与 token 用量（quiet 模式仍保留）。"""
    try:
        txt = re.sub(r"\x1b\[[0-9;]*m", "", open(logf, errors="replace").read())
    except OSError:
        return {}
    m = re.search(r"\[(guard|completed|cancelled|error|provider_error)(?: · ([^\[\]]*?))? · (\d+) 步 · (\d+) 次工具 · (\d+) tokens\]", txt)
    if not m:
        return {}
    stop, reason, steps, tools, tokens = m.group(1), m.group(2) or "", int(m.group(3)), int(m.group(4)), int(m.group(5))
    kind = None
    if stop == "guard":
        if "相同工具调用" in reason: kind = "loop"
        elif "token" in reason: kind = "tokens"
        elif "步数" in reason: kind = "steps"
        elif "墙钟" in reason: kind = "time"
    return {"stoppedBy": stop, "guardKind": kind, "stopReason": reason,
            "steps": steps, "toolCalls": tools, "tokens": tokens}


def classify_error(text: str) -> str | None:
    t = (text or "").lower()
    if "离线 Mock 模型驱动" in text or "provider_error" in text or "全部模型均不可用" in text:
        return "mock-fallback" if "离线 Mock 模型驱动" in text else "provider-error"
    if any(k in t for k in ("promotion_model_limit_reached", "rate_limit_exceeded", "429", "too many requests")):
        return "rate_limit"
    return None


def run_bro2(cid: str, logf: str, timeout: int = 3900) -> tuple[int, str]:
    cmd = (
        f'cd /bro2 && AGENTOS_LIVE_PROVIDER={PROVIDER} '
        'node --experimental-strip-types --no-warnings bin/agentos.ts run '
        f'--model {PROVIDER} --task "$(cat /app/instruction.md)" '
        '--preset standard --auto-approve --quiet --strict'
    )
    cp = run(["docker", "exec", cid, "bash", "-lc", cmd], timeout=timeout)
    txt = (cp.stdout or "") + (cp.stderr or "")
    with open(logf, "w", encoding="utf-8") as f:
        f.write(txt)
    return cp.returncode, txt


MINIMAL_AGENT = r'''
// 最小 harness：仅一条系统提示 + bash 工具 + 模型循环；无治理/RSI/预算/记忆/权限脚手架
import { readFileSync } from "node:fs";
const BASE = "https://api.kilo.ai/api/gateway/v1";
const MODEL = "__MODEL__";
const instruction = readFileSync("/app/instruction.md", "utf8");
const TOOLS = [{ type: "function", function: {
  name: "bash", description: "Run a shell command in /app",
  parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
}}];
const msgs = [
  { role: "system", content: "You are a coding agent. Work in /app using the bash tool. Solve the task, then answer." },
  { role: "user", content: instruction },
];
const exec = (await import("node:child_process")).spawnSync;
let calls = 0;
for (let step = 0; step < 60; step++) {
  const r = await fetch(BASE + "/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages: msgs, tools: TOOLS, tool_choice: "auto", temperature: 0 }),
  });
  const j = await r.json();
  if (r.status !== 200) { console.log("MINIMAL_PROVIDER_ERROR", r.status, JSON.stringify(j).slice(0, 300)); process.exit(2); }
  const msg = j.choices?.[0]?.message;
  if (!msg) { console.log("MINIMAL_PROVIDER_ERROR empty message"); process.exit(2); }
  msgs.push(msg);
  calls++;
  const tcs = msg.tool_calls ?? [];
  if (!tcs.length) { console.log("MINIMAL_DONE calls=" + calls); process.exit(0); }
  for (const tc of tcs) {
    let args = {}; try { args = JSON.parse(tc.function.arguments); } catch {}
    const cmd = String(args.command ?? "");
    const p = exec("bash", ["-lc", cmd], { cwd: "/app", timeout: 120000, encoding: "utf8" });
    const out = ((p.stdout ?? "") + (p.stderr ?? "")).slice(-4000);
    msgs.push({ role: "tool", tool_call_id: tc.id, content: out || "(no output)" });
  }
}
console.log("MINIMAL_STEP_LIMIT calls=" + calls);
'''.replace("__MODEL__", MODEL)


def run_minimal(cid: str, logf: str, timeout: int = 3900) -> tuple[int, str]:
    agent = os.path.join(LOGDIR, "minimal-agent.mjs")
    os.makedirs(LOGDIR, exist_ok=True)
    with open(agent, "w", encoding="utf-8") as f:
        f.write(MINIMAL_AGENT)
    cp = run(["docker", "cp", agent, f"{cid}:/tmp/minimal-agent.mjs"], timeout=60)
    if cp.returncode != 0:
        return 124, f"docker cp fail: {cp.stderr[-200:]}"
    cp = run(["docker", "exec", cid, "bash", "-lc",
              "cd /app && node --experimental-strip-types /tmp/minimal-agent.mjs"], timeout=timeout)
    txt = (cp.stdout or "") + (cp.stderr or "")
    with open(logf, "w", encoding="utf-8") as f:
        f.write(txt)
    return cp.returncode, txt


def run_one_trial(task: str, repeat: int, arm: str) -> dict:
    t0 = time.time()
    tag = f"bro2-tb21:{task}"
    if not image_ok(tag):
        return {"arm": arm, "task": task, "repeat": repeat, "status": "error",
                "err": "missing-image", "ts": now()}
    for attempt in range(MAX_RETRIES + 1):
        throttle()
        cid = start_container(task, repeat, arm)
        if not cid:
            return {"arm": arm, "task": task, "repeat": repeat, "status": "error",
                    "err": "container-start-fail", "ts": now()}
        os.makedirs(LOGDIR, exist_ok=True)
        logf = os.path.join(LOGDIR, f"{arm}-{task}-r{repeat}-a{attempt}.log")
        try:
            rc, txt = (run_bro2 if arm == "bro2" else run_minimal)(cid, logf)
            kind = classify_error(txt)
            if kind:
                if attempt < MAX_RETRIES:
                    wait = min(RETRY_CAP, RETRY_BASE * (2 ** attempt)) + random.uniform(0, 3)
                    print(f"  [{arm}/{task} r{repeat}] {kind}，退避 {wait:.0f}s 后重试 {attempt+1}/{MAX_RETRIES}", flush=True)
                    time.sleep(wait)
                    continue
                return {"arm": arm, "task": task, "repeat": repeat, "status": "error",
                        "err": kind, "bro2_rc": rc, "wallSeconds": round(time.time() - t0, 1),
                        "log": os.path.relpath(logf, ROOT), "ts": now(), "attempts": attempt + 1}
            cleanup_orphans(cid)
            reward, vnote = verify_in_container(cid)
            trace = parse_trace(logf)
            m = re.search(r"(\d+)\s*步", txt) or re.search(r"calls=(\d+)", txt)
            steps = trace.get("steps") or (int(m.group(1)) if m else None)
            return {"arm": arm, "tag": TAG, "task": task, "repeat": repeat, "status": "ok",
                    "reward": reward, "verifyNote": vnote, "agentRc": rc, "steps": steps,
                    "wallSeconds": round(time.time() - t0, 1),
                    "log": os.path.relpath(logf, ROOT), "ts": now(),
                    "provider": PROVIDER, "model": MODEL, "pipMirror": PIP_MIRROR,
                    "policy": POLICY, "budgetAdvisoryRatio": ADVISORY,
                    "stoppedBy": trace.get("stoppedBy"), "guardKind": trace.get("guardKind"),
                    "stopReason": trace.get("stopReason"), "tokens": trace.get("tokens"),
                    "attempts": attempt + 1, "comparableToLeaderboard": "positioning-only"}
        finally:
            run(["docker", "rm", "-f", cid], timeout=120)


def print_status() -> None:
    if not os.path.exists(RESULTS):
        print("尚无结果文件")
        return
    rows = [json.loads(l) for l in open(RESULTS, errors="replace") if l.strip()]
    for arm in ("bro2", "minimal"):
        sub = [r for r in rows if r.get("arm") == arm]
        ok = [r for r in sub if r.get("status") == "ok"]
        err = [r for r in sub if r.get("status") == "error"]
        p = sum(r["reward"] for r in ok)
        print(f"{arm:8s}: ok={len(ok)}/{len(sub)} (pass={p}/{len(ok)} = {p/len(ok) if ok else 0:.4f}) "
              f"error={len(err)} -> { {k: sum(1 for r in err if r.get('err') == k) for k in set(r.get('err') for r in err)} }")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--arm", choices=["bro2", "minimal"], default="bro2")
    ap.add_argument("--smoke", action="store_true", help="仅跑 1 题 × 1 次")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--repeat", type=int, default=REPEAT)
    ap.add_argument("--start", type=int, default=0, help="任务切片起点（并行分片用）")
    ap.add_argument("--end", type=int, default=len(TASKS), help="任务切片终点（不含）")
    ap.add_argument("--tasks", default="", help="逗号分隔的指定任务名（优先于切片）")
    args = ap.parse_args()
    if args.status:
        print_status()
        return
    tasks = ([t.strip() for t in args.tasks.split(",") if t.strip()] if args.tasks
             else TASKS[:1] if args.smoke else TASKS[args.start:args.end])
    done = load_done(args.arm)
    count = 0
    for task in tasks:
        for r in range(1, (1 if args.smoke else args.repeat) + 1):
            if (task, r) in done:
                continue
            if args.limit and count >= args.limit:
                print(f"达到 limit={args.limit}")
                return
            print(f"[{args.arm}] {task} r{r} 开跑 (model={MODEL}) ...", flush=True)
            row = run_one_trial(task, r, args.arm)
            append_result(row)
            count += 1
            print(f"  -> status={row['status']} reward={row.get('reward')} err={row.get('err')} "
                  f"wall={row.get('wallSeconds')}s", flush=True)
    print_status()


if __name__ == "__main__":
    main()
