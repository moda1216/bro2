#!/usr/bin/env python3
"""Harness Leaderboard 横向对比统计报告生成（只读证据，不改判据）

输入：
  data/bench/external/harness-lb-compare/trials.jsonl        （bro2 / minimal 双臂真跑）
  data/bench/external/harness-lb-compare/leaderboard-7tasks-snapshot.json（带出处榜单快照）
输出：
  data/bench/external/harness-lb-compare/report.json

口径（对齐榜单）：
  - 只计 status=ok 为有效样本；error 单独归因，不进分母
  - rate = mean_over_tasks(mean_over_attempts(pass))；3 次尝试时等同有效 trial 平均通过率
  - reliability(3/3) / (>=1/3) 按 (task, repeat) 分组
  - Δ(bro2 - minimal) 用任务级配对 bootstrap 95% CI（按 7 题重采样，避免同题 3 次伪重复）
  - 绝对分数仅 positioning-only（模型不同）；Δ 才是模型无关的 harness 增益
"""
from __future__ import annotations

import json
import math
import os
import random
from collections import Counter, defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIR = os.path.join(ROOT, "data/bench/external/harness-lb-compare")
TRIALS = os.path.join(DIR, "trials.jsonl")
SNAP = os.path.join(DIR, "leaderboard-7tasks-snapshot.json")
OUT = os.path.join(DIR, "report.json")
TASKS = ["adaptive-rejection-sampler", "bn-fit-modify", "break-filter-js-from-html",
         "build-cython-ext", "cancel-async-tasks", "constraints-scheduling",
         "modernize-scientific-stack"]


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return (0.0, 0.0)
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (max(0.0, c - h), min(1.0, c + h))


def arm_stats(rows: list[dict]) -> dict:
    ok = [r for r in rows if r.get("status") == "ok"]
    err = [r for r in rows if r.get("status") == "error"]
    by_task = defaultdict(list)
    for r in ok:
        by_task[r["task"]].append(float(r.get("reward") or 0))
    # 榜单 cell 口径：每任务先求 attempt 均值，再对任务取均值
    task_rates = {t: sum(v) / len(v) for t, v in by_task.items()}
    rate = sum(task_rates.values()) / len(task_rates) if task_rates else 0.0
    per_task = {t: {"n": len(v), "pass": int(sum(v)), "rate": round(task_rates[t], 4)}
                for t, v in sorted(by_task.items())}
    # reliability
    rel = {t: len(v) for t, v in by_task.items()}
    rel3 = [t for t, n in rel.items() if n == 3 and sum(by_task[t]) == 3]
    rel_ge1 = [t for t, n in rel.items() if n == 3 and sum(by_task[t]) >= 1]
    rel_denom = sum(1 for n in rel.values() if n == 3)
    k = sum(int(r.get("reward") or 0) for r in ok)
    lo, hi = wilson(k, len(ok))
    return {
        "n_trials": len(rows), "n_ok": len(ok), "n_error": len(err),
        "error_counts": dict(Counter(r.get("err") for r in err)),
        "pass": k, "pass_rate_trial": round(k / len(ok), 4) if ok else 0.0,
        "wilson95": [round(lo, 4), round(hi, 4)],
        "rate_per_task_mean": round(rate, 4),
        "per_task": per_task,
        "reliability": {
            "tasks_with_3_trials": rel_denom,
            "solved_all_3": len(rel3), "all_3_rate": round(len(rel3) / rel_denom, 4) if rel_denom else 0.0,
            "solved_at_least_1": len(rel_ge1), "at_least_1_rate": round(len(rel_ge1) / rel_denom, 4) if rel_denom else 0.0,
        },
        "avg_wall_seconds": round(sum(r.get("wallSeconds") or 0 for r in ok) / len(ok), 1) if ok else 0,
        # 稳定性指标：guard 触发率 / token 触顶率 / 步数中位 / 墙钟 P95 / 3 次一致题数
        "guard_rate": round(sum(1 for r in ok if r.get("stoppedBy") == "guard") / len(ok), 4) if ok else 0.0,
        "guard_kinds": dict(Counter(r.get("guardKind") for r in ok if r.get("guardKind"))),
        "token_cap_rate": (round(sum(1 for r in ok if (r.get("tokens") or 0) >= 240000)
                                 / sum(1 for r in ok if r.get("tokens") is not None), 4)
                           if any(r.get("tokens") is not None for r in ok) else None),
        "median_steps": (sorted(r["steps"] for r in ok if r.get("steps") is not None)
                         [sum(1 for r in ok if r.get("steps") is not None) // 2]
                         if any(r.get("steps") is not None for r in ok) else None),
        "p95_wall_seconds": (sorted(r.get("wallSeconds") or 0 for r in ok)
                             [min(len(ok) - 1, int(0.95 * len(ok)))] if ok else 0),
        "consistent_3of3_tasks": sum(1 for v in by_task.values() if len(v) == 3 and len(set(v)) == 1),
    }


def paired_delta(rows: list[dict], B: int = 10000, seed: int = 42) -> dict:
    by_key = defaultdict(dict)
    for r in rows:
        if r.get("status") == "ok":
            by_key[(r["task"], int(r["repeat"]))][r["arm"]] = float(r.get("reward") or 0)
    pairs = [(k, v["bro2"], v["minimal"]) for k, v in by_key.items() if "bro2" in v and "minimal" in v]
    if not pairs:
        return {"n_pairs": 0, "delta": None, "ci95": None}
    obs = sum(a - b for _, a, b in pairs) / len(pairs)
    # 按任务重采样（7 题），避免同题 3 次伪重复
    tasks = sorted(set(k[0] for k, _, _ in pairs))
    by_task = defaultdict(list)
    for (t, _), a, b in pairs:
        by_task[t].append(a - b)
    rng = random.Random(seed)
    boots = []
    for _ in range(B):
        sample = [rng.choice(tasks) for _ in tasks]
        vals = [d for t in sample for d in by_task[t]]
        if vals:
            boots.append(sum(vals) / len(vals))
    boots.sort()
    lo = boots[int(0.025 * len(boots))]
    hi = boots[int(0.975 * len(boots))]
    b_wins = sum(1 for _, a, b in pairs if a > b)
    m_wins = sum(1 for _, a, b in pairs if a < b)
    return {"n_pairs": len(pairs), "n_tasks": len(tasks), "delta": round(obs, 4),
            "ci95": [round(lo, 4), round(hi, 4)], "bro2_wins": b_wins, "minimal_wins": m_wins,
            "significant_at_95": not (lo <= 0 <= hi)}


def main() -> None:
    rows = [json.loads(l) for l in open(TRIALS, errors="replace") if l.strip()]
    snap = json.load(open(SNAP, encoding="utf-8"))
    arms = {a: arm_stats([r for r in rows if r.get("arm") == a]) for a in ("bro2", "minimal")}
    delta = paired_delta(rows)
    # 定位：bro2 绝对 rate 落在榜单 9 个 setup 分布的哪个分位（positioning-only）
    b_rate = arms["bro2"]["rate_per_task_mean"]
    positions = {}
    for name, s in snap["by_setup"].items():
        ranks = [r["rate7"] for r in s["ranking"]]
        below = sum(1 for x in ranks if x < b_rate)
        positions[name] = {"setup_min": s["min"], "setup_median": s["median"], "setup_max": s["max"],
                           "bro2_below_harness_count": below, "n_harness": s["n_harness"],
                           "bro2_vs_min": round(b_rate - s["min"], 4),
                           "bro2_vs_median": round(b_rate - s["median"], 4),
                           "bro2_vs_max": round(b_rate - s["max"], 4)}
    by_tag = {}
    for tag in sorted({r.get("tag", "") for r in rows}):
        sub = [r for r in rows if r.get("tag", "") == tag]
        by_tag[tag or "baseline"] = {
            "arms": {a: arm_stats([r for r in sub if r.get("arm") == a]) for a in ("bro2", "minimal")},
            "paired_delta": paired_delta(sub),
        }
    out = {
        "kind": "harness-leaderboard-bro2-comparison",
        "generated_at": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
        "model_bro2": "upstage/solar-mini-4-5-free (kilo anonymous gateway)",
        "tasks": TASKS,
        "source_leaderboard": {
            "release": snap["release"], "source": snap["source"],
            "bucket": snap["bucket"], "source_sha256": snap["source_sha256"],
            "noise_full_87": snap["noise_full_87"], "noise_7tasks": snap["noise_7tasks"],
        },
        "arms": arms,
        "paired_delta_bro2_minus_minimal": delta,
        "by_tag": by_tag,
        "positioning_only": positions,
        "honesty": [
            "bro2 评测模型弱于榜单模型，绝对分数仅 positioning-only，禁止宣称与榜单同模型 Δ",
            "同模型 bro2 vs minimal 的配对 Δ 才是模型无关的 harness 增益，可与榜单 harness 效应量/噪声基线对照",
            "error 一律不进分母并单独归因；未跑满 3 次的题不计入 reliability",
            "双臂统一注入国内 PyPI 镜像（仅消除本地 pypi.org >12s 的基础设施延迟，不改任务/判分/模型），最终 42/42 有效、0 error",
            "统一单 trial 超时 1200s（已完成有效 trial 最长 566s，不受影响）；限流/端点错误经退避重试后串行补齐",
            "未改 L4 / verdict，不写 external-results.json；第三方榜单成绩不记入 bro2 名下",
        ],
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print("已生成", OUT)
    for a, s in arms.items():
        print(f"  {a:8s}: ok={s['n_ok']}/{s['n_trials']} rate={s['rate_per_task_mean']:.4f} "
              f"CI={s['wilson95']} err={s['error_counts']}")
    print("  Δ(bro2-minimal):", delta)


if __name__ == "__main__":
    main()
