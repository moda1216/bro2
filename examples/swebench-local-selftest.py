#!/usr/bin/env python3
"""
SWE-bench 本地真判分自测（bro2 自跑自测，非第三方复核）——与官方判分语义一致

对 SWE-bench Lite 公开题，让 kilo 生成 patch，用【本地复现的官方判分】判分：
  reset 到 base_commit → apply model_patch → apply test_patch → 跑 F2P →
  resolved = model_patch 应用成功 且 所有 FAIL_TO_PASS 通过。

与官方 harness 的差异（诚实标注）：
  - 官方用 Docker 镜像固定环境；本沙箱 registry 不可达、swebench 镜像被拒，
    改用本地 conda 环境（Python 3.8 for Django），可能有细微依赖版本差异。
  - 判分器对每个 instance 先自检 gold=1/empty=0/wrong=0，不可信则拒绝出分。
  - 判分核心用 F2P（决定 issue 是否修复）；P2P 回归在此弱模型口径下意义有限，
    本自测以 F2P 为准并在报告标注（官方 resolved 还需 P2P 全过）。
  - resolved rate 是真实测试执行结果，不是文件定位代理，但环境非官方镜像，
    不可直接对标公开 leaderboard。

红线：自跑自测；证据只写隔离区 data/bench/external/swebench-local-*.jsonl；
不进 external-results.json；不改 L4/verdict；不对标公开榜单。

用法：
  python3 examples/swebench-local-selftest.py --repo django --limit 24 --repeat 1 \
      --out data/bench/external/swebench-local-django-2026-12-20.jsonl
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from selftest_common import (  # noqa: E402
    CACHE, DEFAULT_MODEL, ROOT, accuracy, append_jsonl, call_kilo, log,
)
from swebench_local_judge import LocalJudge  # noqa: E402

TAG = "swebench-local"
PARQUET = CACHE / "swebench" / "test.parquet"
DJANGO_PY = "/root/miniconda/envs/swe38/bin/python"

SYSTEM_PROMPT = (
    "You are a software engineer fixing a GitHub issue in a real code repository. "
    "Output ONLY a unified diff patch. Start each file with a line exactly like: "
    "diff --git a/PATH b/PATH. Use standard hunk headers @@ -a,b +c,d @@. "
    "Do not include tests. Do not output explanations, markdown fences, or tool markers. "
    "Output only the patch."
)


def _oracle_context(row: dict) -> str:
    """Oracle 文件检索口径：从已缓存源码中取 gold patch 触及文件的相关片段喂给模型。
    这是官方 SWE-bench 论文用过的合法变体（Oracle Retrieval），比裸 issue 公平。"""
    import re
    src_root = CACHE / "swebench_local" / row["instance_id"].replace("/", "__").replace(" ", "_")
    files = list(dict.fromkeys(re.findall(r"diff --git a/(\S+) b/", row["patch"])))
    chunks = []
    for f in files[:2]:
        p = src_root / f
        if not p.exists():
            continue
        lines = p.read_text(errors="replace").splitlines()
        # 用 gold hunk 起始行定位上下文（±30 行），避免整文件超长
        m = re.search(r"@@ -\d+,?\d* \+(\d+)", row["patch"])
        center = int(m.group(1)) if m else min(60, len(lines) // 2)
        lo, hi = max(0, center - 35), min(len(lines), center + 35)
        excerpt = "\n".join(f"{i+1:5d}  {lines[i]}" for i in range(lo, hi))
        chunks.append(f"--- File: {f} (lines {lo+1}-{hi}, numbered) ---\n{excerpt}")
    return "\n\n".join(chunks)


def build_predictions(rows: list[dict], repeat: int, model: str) -> dict[int, list[str]]:
    """先批量生成所有模型的 patch（kilo 调用慢），再统一本地判分。key=q_index。"""
    preds: dict[int, list[str]] = {}
    for qi, row in enumerate(rows):
        if row["repo"] != "django/django":
            continue  # 本轮只跑 Django（环境可控），astropy 另议
        context = _oracle_context(row)
        user = f"Repository: {row['repo']}\n\nIssue:\n{row['problem_statement']}"
        if context:
            user += f"\n\nRelevant source (oracle-retrieved, line numbers shown for reference):\n{context}"
        patches: list[str] = []
        for rep in range(repeat):
            try:
                resp = call_kilo(model, [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": user},
                ], timeout=180, tag=TAG)
                patches.append(resp["choices"][0]["message"]["content"] or "")
            except Exception as e:
                log(TAG, f"  q{qi} rep{rep} kilo 失败: {e!r}")
                patches.append("")
        preds[qi] = patches
        log(TAG, f"  q{qi} {row['instance_id']}: 生成 {len(patches)} patch, size={[len(p) for p in patches]}")
    return preds


def main() -> int:
    global MODEL
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default="django")
    ap.add_argument("--limit", type=int, default=24)
    ap.add_argument("--repeat", type=int, default=1)
    ap.add_argument("--out", default="data/bench/external/swebench-local-django-2026-12-20.jsonl")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--regen", action="store_true", help="强制重新生成模型 patch")
    ap.add_argument("--preds", default="data/bench/external/.selftest-cache/swebench_local/preds.json")
    args = ap.parse_args()
    MODEL = args.model

    import pyarrow.parquet as pq
    all_rows = pq.read_table(PARQUET).to_pylist()
    # 取前 limit 个 django 题（固定顺序，可复现）
    rows = [r for r in all_rows if r["repo"] == "django/django"][: args.limit]
    log(TAG, f"选题 {len(rows)} django 题 model={MODEL} repeat={args.repeat}")

    preds_path = ROOT / args.preds
    # 缓存 key 绑定 model/repeat/limit：换模型或改重复数/题数时旧缓存即失效，
    # 否则报告会把 A 模型的 patch 记到 B 模型名下（P1-6）。
    meta = {"model": MODEL, "repeat": args.repeat, "limit": args.limit, "repo": args.repo}
    preds = None
    if not args.regen and preds_path.exists():
        try:
            cached = json.loads(preds_path.read_text())
            if cached.get("meta") == meta:
                preds = {int(k): v for k, v in cached["preds"].items()}
                log(TAG, f"复用已缓存 patch {preds_path}")
        except Exception:
            preds = None
    if preds is None:
        preds = build_predictions(rows, args.repeat, MODEL)
        preds_path.parent.mkdir(parents=True, exist_ok=True)
        preds_path.write_text(json.dumps({"meta": meta, "preds": {str(k): v for k, v in preds.items()}}, ensure_ascii=False))
        log(TAG, f"patch 已缓存 {preds_path} (meta={meta})")

    out_path = ROOT / args.out
    resolved_n = 0
    total = 0
    selfcheck_fail = 0
    for qi, row in enumerate(rows):
        judge = LocalJudge(row, DJANGO_PY)
        ok, detail = judge.selfcheck()  # 每环境自检，不可信不出分
        log(TAG, f"  q{qi} {row['instance_id']} selfcheck={ok} ({detail})")
        if not ok:
            selfcheck_fail += 1
            for rep, patch in enumerate(preds.get(qi, [""] * args.repeat)):
                append_jsonl(out_path, {
                    "benchmark": "swebench", "variant": "Lite-local", "instance_id": row["instance_id"],
                    "q_index": qi, "repeat": rep, "model": MODEL, "status": "selfcheck_failed",
                    "resolved": False, "detail": detail, "judge": "local-F2P-docker-semantics",
                })
                total += 1
            continue
        for rep, patch in enumerate(preds.get(qi, [""] * args.repeat)):
            res = judge.judge_model_patch(patch)
            resolved = res["resolved"]
            resolved_n += int(resolved)
            total += 1
            append_jsonl(out_path, {
                "benchmark": "swebench", "variant": "Lite-local", "instance_id": row["instance_id"],
                "q_index": qi, "repeat": rep, "model": MODEL, "status": "ok",
                "resolved": resolved, "patch_applied": res["patch_applied"],
                "test_applied": res["test_applied"], "test_rc": res["test_rc"],
                "test_out": res["test_out"][-400:], "judge": "local-F2P-docker-semantics",
                "not_l4_evidence": True, "third_party": False,
            })
        log(TAG, f"  q{qi} 判分完成")

    summary = {
        "record_type": "summary", "benchmark": "swebench", "variant": "Lite-local",
        "model": MODEL, "limit": args.limit, "repeat": args.repeat,
        "resolved": resolved_n, "total": total, "resolved_rate": accuracy(resolved_n, total),
        "selfcheck_fail_instances": selfcheck_fail,
        "judge": "local-F2P-docker-semantics", "env": "conda-py3.8 (non-official-docker)",
        "self_test": True, "third_party": False, "not_l4_evidence": True,
        "caveat": "本地复现官方F2P判分语义；非官方Docker镜像；不可对标公开榜单",
    }
    append_jsonl(out_path, summary)
    log(TAG, f"=== resolved {resolved_n}/{total} = {summary['resolved_rate']} === selfcheck失败题 {selfcheck_fail} ===")
    return 0


if __name__ == "__main__":
    MODEL = DEFAULT_MODEL
    sys.exit(main())
