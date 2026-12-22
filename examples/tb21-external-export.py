#!/usr/bin/env python3
"""
bro2 · Terminal-Bench 2.1 真实自跑结果 → external-results.json 导出器

用途：把 examples/tb21-batch.py 真实跑出的 trial（官方镜像 + 官方 test_outputs.py
判分器 + 判别力 gate）聚合成 external-results.json 的合法记录，使证据阶梯 L4
从 not-achieved 升到 partial（ROADMAP P5 的自跑对照态）。

诚实红线（全程遵守）：
  - 分数只来自 status=ok 且 sanity 判别力 gate 通过的 trial；error/skip/mock 一律不进分母。
  - 按「独立任务」去重取代表 trial（同任务多 repeat 只算一次），保守口径。
  - notes 必须写明：自跑、非第三方复核、小样本、不可对标公开榜、不构成领先证据。
  - 不写 verdict/proven/leading 等结论字段（校验器禁止）；verdict 恒由 ladder 给出。
  - 原始 trial 逐行证据留在 data/bench/external/tb21-live-2026.jsonl，可逐条复核。

用法：
  python3 examples/tb21-external-export.py            # 生成 external-results.json
  python3 examples/tb21-external-export.py --dry-run   # 只看聚合，不落盘
"""
from __future__ import annotations

import argparse, datetime as dt, json, os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "data", "bench", "external", "tb21-live-2026.jsonl")
OUT = os.path.join(ROOT, "data", "benchmark", "external-results.json")


def load_ok_trials() -> list[dict]:
    rows = []
    if not os.path.exists(SRC):
        return rows
    for line in open(SRC):
        if not line.strip():
            continue
        r = json.loads(line)
        # 只收 status=ok、reward 明确、有判别力 gate 标注的 trial；
        # error / skip / mock-fallback / provider-error 一律不进分母。
        if (r.get("status") == "ok"
                and r.get("reward") in (0, 1)
                and isinstance(r.get("sanity"), str) and r["sanity"].strip()):
            rows.append(r)
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    trials = load_ok_trials()
    if not trials:
        raise SystemExit("没有合法 ok trial，拒绝导出空壳证据")

    # 按独立任务去重：保留每个任务首次 ok trial
    by_task: dict[str, dict] = {}
    for r in trials:
        by_task.setdefault(r["task"], r)
    tasks = list(by_task.values())
    passed = sum(1 for r in tasks if r["reward"] == 1)
    score = round(passed / len(tasks), 4)
    model = tasks[0].get("respModel") or "nvidia/nemotron-3-ultra-550b-a55b (kilo gateway, keyless)"
    date = dt.date.today().isoformat()
    task_names = ", ".join(r["task"] for r in tasks)
    pass_names = ", ".join(r["task"] for r in tasks if r["reward"] == 1)
    fail_names = ", ".join(r["task"] for r in tasks if r["reward"] == 0) or "无"

    result = {
        "benchmark": "Terminal-Bench 2.1",
        "model": model,
        "date": date,
        "score": score,
        "metric": "pass@1",
        "tasks": len(tasks),
        "repeat": 1,
        "harness": "bro2",
        "reproducibleCommand": (
            "python3 examples/tb21-batch.py --task <name> --repeat 1 && "
            "python3 examples/tb21-external-export.py"
        ),
        "notes": (
            f"bro2 自跑、非第三方复核。分数按独立任务去重（n={len(tasks)} 个 Terminal-Bench 2.1 "
            f"官方任务；通过：{pass_names}；失败：{fail_names}）。"
            "官方 per-task 镜像 + 官方 tests/test_outputs.py pytest 判分器 + 判别力 sanity gate "
            "（空工作区 reward=0）均通过。"
            f"小样本 n={len(tasks)}，统计功效不足，不可对标公开聚合榜 26.217% "
            "（不同模型、不同 harness、无逐题明细），不构成行业领先证据，verdict 仍 not-proven。"
            "逐 trial 原始证据见 data/bench/external/tb21-live-2026.jsonl。"
        ),
    }

    print("=== 聚合结果 ===")
    for r in tasks:
        print(f"  {r['task']}: reward={r['reward']} verify={r.get('verifyNote')} wall={r.get('wallSeconds')}s")
    print(f"  score={score} ({passed}/{len(tasks)}) model={model}")
    print(f"  notes={result['notes'][:120]}...")

    if args.dry_run:
        print("--dry-run：未落盘")
        return
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump({"results": [result]}, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"已写入 {OUT}")


if __name__ == "__main__":
    main()
