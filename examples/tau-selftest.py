#!/usr/bin/env python3
"""
τ-bench (tau-bench) 自测适配器（bro2 自跑自测，非第三方复核）

用 kilo 真实端点跑 Sierra τ-bench 的 retail 域公开 test 任务，用 τ-bench 官方
Env.calculate_reward（数据库状态哈希对比 + outputs 校验）判分，多次重复求平均。

红线：
  - 自跑自测，适配器自建；判分器为 τ-bench 官方包（commit 59a200c6）；
  - 结果只写隔离区 data/bench/external/tau-selftest-*.jsonl，绝不进 external-results.json；
  - 不改 L4 / verdict，不可对标公开榜单。
口径诚实说明：
  - τ-bench 原协议是【多轮：user simulator + agent + 工具环境】，reward 基于最终数据库状态。
  - 本自测是【单轮规划口径】：把 task.instruction + 全部工具 schema 一次给模型，让模型输出
    完整 action 序列，再用官方 Env 应用并判分。缺少 user simulator 的逐轮信息补齐，本分数
    显著低于官方榜单是预期的，只反映"裸模型单轮规划 + 官方 reward"的内部参考。
  - 判分器是真官方的：gold actions → reward=1.0，空 actions → reward=0.0（已验证）。

固定坐标：
  - tau-bench 官方包 commit 59a200c6d575d595120f1cb70fea53cef0632f6b（pip 装后 direct_url.json 记录）
  - retail tasks_test.py SHA256=6f094689...（115 题，官方 test split）

用法：
  python3 examples/tau-selftest.py --limit 30 --repeat 3 \
      --out data/bench/external/tau-selftest-2026-12-20.jsonl
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from selftest_common import (  # noqa: E402
    DEFAULT_MODEL, ROOT, accuracy, append_jsonl, call_kilo, log,
)

TAG = "tau"
TAU_COMMIT = "59a200c6d575d595120f1cb70fea53cef0632f6b"
TASKS_SHA = "6f09468923c6cfb6162e94fe659264d6aee70816c18d51278fb4a581db7765a4"

SYSTEM_PROMPT = (
    "You are a customer service agent. You will be given a user request and a set of API tools. "
    "Plan the complete sequence of tool calls needed to fulfill the request, following the domain "
    "policy. Output ONLY a JSON array of tool calls, each as {\"name\": <tool_name>, "
    "\"arguments\": {<kwargs>}}. Do not output explanations. If the user must be told something, "
    "include a call to respond with {\"content\": \"...\"}. Output nothing else."
)


def build_env():
    from tau_bench.envs.retail.data import load_data
    from tau_bench.envs.retail.tools import ALL_TOOLS
    from tau_bench.envs.retail.tasks_test import TASKS_TEST
    from tau_bench.envs.retail.rules import RULES
    from tau_bench.envs.retail.wiki import WIKI
    from tau_bench.envs.base import Env
    return load_data, ALL_TOOLS, TASKS_TEST, RULES, WIKI, Env


def kwargs_to_action(name: str, arguments: dict):
    from tau_bench.types import Action
    return Action(name=name, kwargs=arguments or {})


def call_kilo_actions(model: str, instruction: str, tools: list[dict], timeout: int) -> list[dict]:
    """返回模型输出的 action 列表（name + arguments）。"""
    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": instruction},
    ]
    resp = call_kilo(model, messages, tools=tools, timeout=timeout, tag=TAG)
    msg = resp.get("choices", [{}])[0].get("message", {})
    actions: list[dict] = []
    # 优先原生 tool_calls
    for tc in msg.get("tool_calls") or []:
        fn = tc.get("function", {})
        name = fn.get("name", "")
        raw = fn.get("arguments", "{}")
        try:
            args = json.loads(raw) if isinstance(raw, str) else (raw or {})
        except json.JSONDecodeError:
            args = {}
        actions.append({"name": name, "arguments": args})
    if actions:
        return actions
    # 兜底：解析文本里的 JSON 数组
    content = msg.get("content") or ""
    try:
        start = content.find("[")
        end = content.rfind("]")
        if start >= 0 and end > start:
            arr = json.loads(content[start:end + 1])
            for a in arr:
                if isinstance(a, dict) and "name" in a:
                    actions.append({"name": a["name"], "arguments": a.get("arguments", {})})
    except json.JSONDecodeError:
        pass
    return actions


def verify_gold(load_data, ALL_TOOLS, TASKS_TEST, RULES, WIKI, Env) -> None:
    """判分器自检：gold actions 必须 reward=1，空 actions 必须 reward=0。"""
    from tau_bench.types import RESPOND_ACTION_NAME

    def mk(i):
        e = Env(data_load_func=load_data, tools=ALL_TOOLS, tasks=TASKS_TEST,
                wiki=WIKI, rules=RULES, user_strategy="human", user_model="gpt-4o", task_index=i)
        e.task = TASKS_TEST[i]
        e.data = load_data()
        e.actions = []
        return e

    e = mk(0)
    for a in e.task.actions:
        if a.name != RESPOND_ACTION_NAME:
            e.step(a)
    gold = e.calculate_reward().reward
    e2 = mk(0)
    empty = e2.calculate_reward().reward
    if gold != 1.0 or empty != 0.0:
        raise RuntimeError(f"判分器自检失败 gold={gold} empty={empty}")
    log(TAG, f"判分器自检通过 gold={gold} empty={empty}")


def main() -> int:
    global MODEL
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=30)
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--out", default="data/bench/external/tau-selftest-2026-12-20.jsonl")
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    args = ap.parse_args()
    MODEL = args.model

    load_data, ALL_TOOLS, TASKS_TEST, RULES, WIKI, Env = build_env()
    from tau_bench.types import RESPOND_ACTION_NAME
    tools = [t.get_info() for t in ALL_TOOLS]
    selected = list(range(min(args.limit, len(TASKS_TEST))))
    log(TAG, f"选题 {len(selected)}/{len(TASKS_TEST)} model={MODEL} repeat={args.repeat} commit={TAU_COMMIT}")
    verify_gold(load_data, ALL_TOOLS, TASKS_TEST, RULES, WIKI, Env)

    out_path = ROOT / args.out
    pass_n = 0
    total = 0
    for ti in selected:
        task = TASKS_TEST[ti]
        per_rep: list[bool] = []
        for rep in range(args.repeat):
            rec: dict[str, Any] = {
                "benchmark": "tau-bench", "domain": "retail", "task_index": ti,
                "repeat": rep, "model": MODEL, "tau_commit": TAU_COMMIT,
            }
            try:
                action_dicts = call_kilo_actions(MODEL, task.instruction, tools, args.timeout)
                e = Env(data_load_func=load_data, tools=ALL_TOOLS, tasks=TASKS_TEST,
                        wiki=WIKI, rules=RULES, user_strategy="human", user_model="gpt-4o", task_index=ti)
                e.task = task
                e.data = load_data()
                e.actions = []
                applied = []
                for ad in action_dicts:
                    act = kwargs_to_action(ad["name"], ad.get("arguments", {}))
                    e.step(act)
                    applied.append({"name": act.name, "kwargs": act.kwargs})
                reward = e.calculate_reward().reward
                valid = reward >= 1.0
                rec.update({"status": "ok", "valid": valid, "reward": reward,
                            "model_actions": applied,
                            "gold_action_count": len([a for a in task.actions if a.name != RESPOND_ACTION_NAME])})
                per_rep.append(valid)
                pass_n += int(valid)
                total += 1
            except Exception as e:  # noqa: BLE001
                rec.update({"status": "error", "error": str(e)[:300]})
                total += 1
            append_jsonl(out_path, rec)
        log(TAG, f"  task#{ti}: {sum(per_rep)}/{len(per_rep)}")

    summary = {
        "record_type": "summary", "benchmark": "tau-bench", "domain": "retail",
        "model": MODEL, "limit": args.limit, "repeat": args.repeat,
        "pass": pass_n, "total": total, "accuracy": accuracy(pass_n, total),
        "self_test": True, "third_party": False, "not_l4_evidence": True,
        "judge": "tau-bench-official-Env.calculate_reward", "tau_commit": TAU_COMMIT,
        "single_turn_planning": True, "no_user_simulator": True,
    }
    append_jsonl(out_path, summary)
    log(TAG, f"=== 完成 {pass_n}/{total} = {summary['accuracy']} ===")
    log(TAG, f"结果: {out_path}")
    return 0


if __name__ == "__main__":
    MODEL = DEFAULT_MODEL
    sys.exit(main())
