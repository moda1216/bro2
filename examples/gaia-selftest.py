#!/usr/bin/env python3
"""
GAIA 自测适配器（bro2 自跑自测，非第三方复核）

用 kilo 真实端点跑 GAIA 公开验证集（165 题），用 GAIA 官方 leaderboard 的
question_scorer 判分（exact-match up to normalization），多次重复求平均。

红线：
  - 自跑自测，适配器自建；判分器为 GAIA 官方 scorer.py（SHA256 固定）；
  - 结果只写隔离区 data/bench/external/gaia-selftest-*.jsonl，绝不进 external-results.json；
  - 不改 L4 / verdict，不可对标公开榜单。
口径诚实说明：
  - 本自测是【纯文本模型、无浏览/文件/代码工具】口径。GAIA 原设计假设 agent 带工具，
    故本分数显著低于官方榜单是预期的，只反映"裸模型 + 官方 scorer"的内部参考。

固定坐标：
  - 验证集 metadata.jsonl SHA256=9b0431f2...（camel-ai/camel 镜像，与 HF LFS 一致）
  - scorer.py SHA256=0d44c07f...（hf-mirror 缓存的 GAIA 官方 leaderboard scorer）

用法：
  python3 examples/gaia-selftest.py --limit 30 --repeat 3 \
      --out data/bench/external/gaia-selftest-2026-12-20.jsonl
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from selftest_common import (  # noqa: E402
    CACHE, DEFAULT_MODEL, ROOT, accuracy, append_jsonl, call_kilo, fetch, log,
)

TAG = "gaia"
META_SHA = "9b0431f2ba975a522a42a6a3ea5841c4297b7d83e19e59ecc7bad984f4ea27e7"
SCORER_SHA = "0d44c07f3046eec521697c22e3eaca8719cc81e422a8eaf32695c5f22bdac6e2"
META_URL = (
    "https://raw.githubusercontent.com/camel-ai/camel/"
    "1626e5a636e31c9de8c931c2fa73a0d90b44406e/benchmark/gaia/Dataset/2023/validation/metadata.jsonl"
)
SCORER_URL = "https://hf-mirror.com/spaces/gaia-benchmark/leaderboard/resolve/main/scorer.py"

# GAIA 官方 system prompt（来自 leaderboard content.py）
SYSTEM_PROMPT = (
    "You are a general AI assistant. I will ask you a question. Report your thoughts, "
    "and finish your answer with the following template: "
    "FINAL ANSWER: [YOUR FINAL ANSWER]. YOUR FINAL ANSWER should be a number OR as few words "
    "as possible OR a comma separated list of numbers and/or strings. If you are asked for a "
    "number, don't use comma to write your number neither use units such as $ or percent sign "
    "unless specified otherwise. If you are asked for a string, don't use articles, neither "
    "abbreviations (e.g. for cities), and write the digits in plain text unless specified "
    "otherwise. If you are asked for a comma separated list, apply the above rules depending "
    "of whether the element to be put in the list is a number or a string."
)


def load_scorer(path: Path):
    spec = importlib.util.spec_from_file_location("gaia_official_scorer", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod.question_scorer


def parse_final_answer(text: str) -> str:
    """抽取 FINAL ANSWER: 后的内容；若无标记则取末行。"""
    m = re.search(r"FINAL ANSWER:\s*(.+?)\s*$", text, re.IGNORECASE | re.DOTALL)
    if m:
        return m.group(1).strip().splitlines()[0].strip()
    lines = [l.strip() for l in text.strip().splitlines() if l.strip()]
    return lines[-1] if lines else ""


def ensure_assets() -> tuple[Path, Path]:
    d = CACHE / "gaia"
    meta = fetch(META_URL, d / "metadata.jsonl", META_SHA, TAG)
    scorer = fetch(SCORER_URL, d / "scorer.py", SCORER_SHA, TAG)
    return meta, scorer


def main() -> int:
    global MODEL
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=30)
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--out", default="data/bench/external/gaia-selftest-2026-12-20.jsonl")
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--with-attachments", action="store_true",
                    help="默认跳过需要附件的题（无文件工具）；开启则连附件题一起问（附件内容不可见）")
    args = ap.parse_args()
    MODEL = args.model

    meta, scorer_path = ensure_assets()
    question_scorer = load_scorer(scorer_path)
    rows = [json.loads(l) for l in meta.read_text(encoding="utf-8").splitlines() if l.strip()]
    if not args.with_attachments:
        rows = [r for r in rows if not (r.get("file_name") or "").strip()]
    selected = rows[: args.limit]
    log(TAG, f"选题 {len(selected)}/{len(rows)}  model={MODEL} repeat={args.repeat}")

    out_path = ROOT / args.out
    pass_n = 0
    total = 0
    for qi, row in enumerate(selected):
        tid = row["task_id"]
        gt = row["Final answer"]
        question = row["Question"]
        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": question},
        ]
        per_rep: list[bool] = []
        for rep in range(args.repeat):
            rec: dict[str, Any] = {
                "benchmark": "gaia", "task_id": tid, "q_index": qi, "repeat": rep,
                "level": row["Level"], "model": MODEL, "has_attachment": bool((row.get("file_name") or "").strip()),
            }
            try:
                resp = call_kilo(MODEL, messages, timeout=args.timeout, tag=TAG)
                msg = resp.get("choices", [{}])[0].get("message", {})
                content = msg.get("content") or ""
                ans = parse_final_answer(content)
                valid = bool(question_scorer(ans, gt))
                rec.update({"status": "ok", "model_answer": ans, "ground_truth": gt,
                            "valid": valid, "raw_content": content[:1200]})
                per_rep.append(valid)
                pass_n += int(valid)
                total += 1
            except Exception as e:  # noqa: BLE001
                rec.update({"status": "error", "error": str(e)[:300], "ground_truth": gt})
                total += 1
            append_jsonl(out_path, rec)
        log(TAG, f"  {tid[:8]} L{row['Level']}: {sum(per_rep)}/{len(per_rep)}  ans={gt}")

    summary = {
        "record_type": "summary", "benchmark": "gaia", "model": MODEL,
        "limit": args.limit, "repeat": args.repeat, "with_attachments": args.with_attachments,
        "pass": pass_n, "total": total, "accuracy": accuracy(pass_n, total),
        "self_test": True, "third_party": False, "not_l4_evidence": True,
        "scorer": "gaia-official-question_scorer", "scorer_sha256": SCORER_SHA,
        "meta_sha256": META_SHA, "no_browse_no_file_tools": True,
    }
    append_jsonl(out_path, summary)
    log(TAG, f"=== 完成 {pass_n}/{total} = {summary['accuracy']} ===")
    log(TAG, f"结果: {out_path}")
    return 0


if __name__ == "__main__":
    MODEL = DEFAULT_MODEL
    sys.exit(main())
