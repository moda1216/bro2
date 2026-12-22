#!/usr/bin/env python3
"""
BFCL 自测适配器（bro2 自跑自测，非第三方复核）

用途：用 kilo 真实端点（免 key，OpenAI 兼容网关）跑 Berkeley Function Calling
Leaderboard (BFCL) 的 simple_python / multiple / parallel 三类，用 BFCL 官方
AST checker 判分，多次重复求平均。

红线（与项目 CAPABILITY-POSITION 一致）：
  - 这是【自跑自测】，适配器为本脚本自建、非官方 leaderboard harness 口径；
  - 结果写隔离区 data/bench/external/bfcl-selftest-*，【绝不】进 external-results.json；
  - 不因本测试改变 L4 / verdict；不可对标公开榜单；仅作内部参考。

可复现三要素：
  - 数据/evaluator 固定 commit 6ea57973c7a6097fd7c5915698c54c17c5b1b6c8；
  - 每类取前 N 题（按数据文件原始顺序），固定选题；
  - 记录每题每次的原始 tool_calls 与判分明细。

用法：
  python3 examples/bfcl-selftest.py --categories simple_python,multiple,parallel \
      --limit 30 --repeat 3 --out data/bench/external/bfcl-selftest-2026-12-20.jsonl
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

# ---- 固定可复现坐标 ----
COMMIT = "6ea57973c7a6097fd7c5915698c54c17c5b1b6c8"
REPO = "ShishirPatil/gorilla"
BFCL_BASE = (
    f"https://raw.githubusercontent.com/{REPO}/{COMMIT}/"
    "berkeley-function-call-leaderboard/bfcl_eval"
)
API_BASE = "https://api.kilo.ai/api/gateway/v1"
# 注：原 550B (nvidia/nemotron-3-ultra-550b-a55b:free) 在 2026-12-20 实测被网关
# DEGRADED（连纯文本都返回 "DEGRADED function cannot be invoked"）。scaledown/toolcall-fast
# 对多函数请求持续 502。实测 upstage/solar-mini-4-5-free 三类 tool_calls 均稳定，
# 故选它作统一自测模型；可用 --model 覆盖。
MODEL = "upstage/solar-mini-4-5-free"

# 期望 SHA256（下载后校验，防止数据漂移）
EXPECTED_SHA = {
    "ast_checker.py": "2aae7a68461a8f76c0be3894c8901b66b56967a1989d3ab066051e3fb97f1538",
    "data/BFCL_v4_simple_python.jsonl": "82dd63ba502eb2520c6b5d1d9a5c4b590e03ff261565175561f6228a367d1991",
    "data/BFCL_v4_multiple.jsonl": "aef168155ebd74b7ac2401198b201343bc7d16d7a3d7e0d4e6d8ee82c6969b2a",
    "data/BFCL_v4_parallel.jsonl": "19f51a82eff42e5d62541aa500115a056eb78f437c2ba1f10415fd7c8e5dda84",
    "data/gt_simple_python.json": "90cd5bc653690ee8e459b5b3f3fc9458606f7f3fcbf795bb51b7dc581f8c86dc",
    "data/gt_multiple.json": "244e00ce9395df948bcafc7bee64e8f9c87ef70887587d83cae45b13699f3047",
    "data/gt_parallel.json": "8a6aa19c1adddc6a5a2f7e40f9dbf30cc7e95815e7b830c90589ab318229e0f0",
    "enums.py": "2182becfa2a1d071ee1db30db593b4758c6bf866aa12d2d4b8daf09175ea518a",
    "type_mappings.py": "1702fb67afbe2c492608e58e2b7d02e46381f50166b47f3c952f76e34c7cd3bd",
    "java_type_converter.py": "2fd4f4b0443b3dd974a1723bb4e45c086d7b352631062da7807ad1ad40706604",
    "js_type_converter.py": "a114e9ff75c025cb52787ac33d6c2fbaa390905c6125a2b3c6afebab232bb5e4",
}

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "bench" / "external" / ".bfcl-cache"


def log(msg: str) -> None:
    print(f"[bfcl] {msg}", flush=True)


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fetch(url: str, dest: Path, expect: str | None, retries: int = 3) -> Path:
    """下载到 dest，校验 SHA256；已存在且校验通过则复用。"""
    if dest.exists() and dest.stat().st_size > 0:
        if expect is None or sha256(dest) == expect:
            return dest
        dest.unlink()
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "bro2-bfcl-selftest/1.0"})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read()
            if expect is not None:
                got = hashlib.sha256(data).hexdigest()
                if got != expect:
                    raise RuntimeError(f"SHA256 不匹配: got={got} expected={expect}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            return dest
        except Exception as e:  # noqa: BLE001
            last = e
            log(f"下载重试 {i+1}/{retries}: {e}")
            time.sleep(1.5)
    raise RuntimeError(f"下载失败: {url} -> {last}")


def ensure_assets() -> Path:
    """准备 evaluator 包 + 三类数据 + ground truth，返回包根目录。"""
    pkg = CACHE / "bfcl_eval"
    # evaluator 文件（本地 stub 不下载，内置）
    ast_dir = pkg / "eval_checker" / "ast_eval"
    ast_dir.mkdir(parents=True, exist_ok=True)
    (pkg / "constants").mkdir(parents=True, exist_ok=True)
    (ast_dir / "type_convertor").mkdir(parents=True, exist_ok=True)

    fetch(f"{BFCL_BASE}/eval_checker/ast_eval/ast_checker.py",
          ast_dir / "ast_checker.py", EXPECTED_SHA["ast_checker.py"])
    # constants：enums / type_mappings 需真实文件；model_config 用最小 stub
    fetch(f"{BFCL_BASE}/constants/enums.py", pkg / "constants" / "enums.py", EXPECTED_SHA["enums.py"])
    fetch(f"{BFCL_BASE}/constants/type_mappings.py", pkg / "constants" / "type_mappings.py", EXPECTED_SHA["type_mappings.py"])
    fetch(f"{BFCL_BASE}/eval_checker/ast_eval/type_convertor/java_type_converter.py",
          ast_dir / "type_convertor" / "java_type_converter.py", EXPECTED_SHA["java_type_converter.py"])
    fetch(f"{BFCL_BASE}/eval_checker/ast_eval/type_convertor/js_type_converter.py",
          ast_dir / "type_convertor" / "js_type_converter.py", EXPECTED_SHA["js_type_converter.py"])

    # model_config stub：ast_checker 仅在函数名含 '.' 时访问 underscore_to_dot；
    # simple/multiple/parallel 均为 Python 标识符（不含 '.'），该分支不触发。
    # underscore_to_dot=True：OpenAI 兼容 API 不允许函数名含 '.'，发给模型时已把 '.' 替换为 '_'；
    # 判分时 checker 用 convert_func_name 把期望名同样转成 '_'，与模型输出键对齐（BFCL 官方等价路径）。
    (pkg / "constants" / "model_config.py").write_text(
        "class _Cfg:\n    underscore_to_dot = True\n"
        "class _Mapping(dict):\n"
        "    def __missing__(self, key):\n        return _Cfg()\n"
        "MODEL_CONFIG_MAPPING = _Mapping()\n",
        encoding="utf-8",
    )
    # __init__.py
    for d in [pkg, pkg / "constants", pkg / "eval_checker", ast_dir, ast_dir / "type_convertor"]:
        (d / "__init__.py").touch()

    # 三类数据 + ground truth
    for cat in ("simple_python", "multiple", "parallel"):
        fetch(f"{BFCL_BASE}/data/BFCL_v4_{cat}.json",
              CACHE / "data" / f"BFCL_v4_{cat}.jsonl", EXPECTED_SHA[f"data/BFCL_v4_{cat}.jsonl"])
        fetch(f"{BFCL_BASE}/data/possible_answer/BFCL_v4_{cat}.json",
              CACHE / "data" / "gt" / f"gt_{cat}.json", EXPECTED_SHA[f"data/gt_{cat}.json"])
    return CACHE


def to_openai_tools(func_defs: list[dict]) -> list[dict]:
    """BFCL Gorilla 函数定义 → OpenAI tools 格式。

    OpenAI 兼容 API 的函数名只允许 [a-zA-Z0-9_-]，故把 '.' 替换为 '_'（BFCL
    underscore_to_dot 模型的等价处理）；判分时 checker 会把期望名同样转换以对齐。
    """
    tools = []
    for f in func_defs:
        params = f.get("parameters", {})
        tools.append({
            "type": "function",
            "function": {
                "name": f["name"].replace(".", "_"),
                "description": f.get("description", ""),
                "parameters": {
                    "type": "object",
                    "properties": params.get("properties", {}),
                    "required": params.get("required", []),
                },
            },
        })
    return tools


def call_kilo(messages: list[dict], tools: list[dict], timeout: int = 180, retries: int = 4) -> dict:
    """调用 kilo 网关，返回解析后的 JSON。对 429/5xx/超时做指数退避。"""
    import urllib.error
    body = {
        "model": MODEL,
        "messages": messages,
        "tools": tools,
        "tool_choice": "auto",
        "max_tokens": 1200,
    }
    data = json.dumps(body).encode("utf-8")
    last: Exception | None = None
    for i in range(retries):
        req = urllib.request.Request(
            f"{API_BASE}/chat/completions",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            last = e
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(2 ** i)
                continue
            raise
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 ** i)
    raise RuntimeError(f"kilo 调用重试 {retries} 次后失败: {last}")


def toolcalls_to_model_output(tool_calls: list[dict]) -> list[dict]:
    """kilo tool_calls → ast_checker 的 model_output 格式。"""
    out = []
    for tc in tool_calls:
        fn = tc.get("function", {})
        name = fn.get("name", "")
        raw = fn.get("arguments", "{}")
        try:
            args = json.loads(raw) if isinstance(raw, str) else (raw or {})
        except json.JSONDecodeError:
            args = {}
        out.append({name: args})
    return out


def gt_to_checker(gt: list[dict]) -> list[dict]:
    """ground_truth 原样即为 checker 的 possible_answer。"""
    return gt


def main() -> int:
    global MODEL
    ap = argparse.ArgumentParser()
    ap.add_argument("--categories", default="simple_python,multiple,parallel")
    ap.add_argument("--limit", type=int, default=30)
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--out", default="data/bench/external/bfcl-selftest-2026-12-20.jsonl")
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--model", default=MODEL, help="kilo 网关上的模型 id（默认 toolcall 稳定的免 key 模型）")
    args = ap.parse_args()

    MODEL = args.model
    cats = [c.strip() for c in args.categories.split(",") if c.strip()]
    log(f"配置 categories={cats} limit={args.limit} repeat={args.repeat} model={MODEL}")

    cache = ensure_assets()
    sys.path.insert(0, str(cache))
    from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker  # type: ignore
    from bfcl_eval.constants.enums import Language  # type: ignore

    out_path = ROOT / args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)

    summary: dict[str, dict] = {}
    for cat in cats:
        rows = [json.loads(l) for l in (cache / "data" / f"BFCL_v4_{cat}.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        gts = [json.loads(l) for l in (cache / "data" / "gt" / f"gt_{cat}.json").read_text(encoding="utf-8").splitlines() if l.strip()]
        gt_map = {g["id"]: g["ground_truth"] for g in gts}
        selected = rows[: args.limit]
        log(f"[{cat}] 选题 {len(selected)}/{len(rows)}")

        cat_pass = 0
        cat_total = 0
        for qi, data in enumerate(selected):
            tid = data["id"]
            gt = gt_map.get(tid)
            if gt is None:
                log(f"  [{cat}] {tid} 无 ground_truth，跳过")
                continue
            tools = to_openai_tools(data["function"])
            # question 是 [ [ {role,content}, ... ] ]，取第一条对话线
            conv = data["question"][0] if data["question"] and isinstance(data["question"][0], list) else data["question"]
            messages = [{"role": m["role"], "content": m["content"]} for m in conv]
            per_repeat = []
            for rep in range(args.repeat):
                rec: dict[str, Any] = {
                    "category": cat, "id": tid, "q_index": qi, "repeat": rep,
                    "model": MODEL, "commit": COMMIT,
                }
                try:
                    resp = call_kilo(messages, tools, timeout=args.timeout)
                    msg = resp.get("choices", [{}])[0].get("message", {})
                    tcs = msg.get("tool_calls") or []
                    mo = toolcalls_to_model_output(tcs)
                    res = ast_checker(data["function"], mo, gt_to_checker(gt), Language.PYTHON, cat, "selftest-model")
                    valid = bool(res.get("valid"))
                    rec.update({
                        "status": "ok", "valid": valid,
                        "tool_calls": tcs, "model_output": mo,
                        "checker_error": res.get("error"),
                        "content": (msg.get("content") or "")[:200],
                    })
                    cat_pass += int(valid)
                    cat_total += 1
                except Exception as e:  # noqa: BLE001
                    rec.update({"status": "error", "error": str(e)[:300]})
                    cat_total += 1
                per_repeat.append(rec)
                with out_path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            # 每题日志
            valids = [r.get("valid") for r in per_repeat if r.get("status") == "ok"]
            log(f"  [{cat}] {tid}: {sum(1 for v in valids if v)}/{len(valids)} 通过")

        summary[cat] = {
            "pass": cat_pass, "total": cat_total,
            "accuracy": round(cat_pass / cat_total, 4) if cat_total else 0.0,
        }
        log(f"[{cat}] 汇总 {cat_pass}/{cat_total} = {summary[cat]['accuracy']}")

    # 汇总写一条 summary 记录
    total_pass = sum(s["pass"] for s in summary.values())
    total_all = sum(s["total"] for s in summary.values())
    summary_rec = {
        "record_type": "summary",
        "model": MODEL, "commit": COMMIT,
        "categories": cats, "limit": args.limit, "repeat": args.repeat,
        "per_category": summary,
        "overall_pass": total_pass, "overall_total": total_all,
        "overall_accuracy": round(total_pass / total_all, 4) if total_all else 0.0,
        "self_test": True, "third_party": False,
        "not_l4_evidence": True,
    }
    with out_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(summary_rec, ensure_ascii=False) + "\n")
    log(f"=== 全部完成：overall {total_pass}/{total_all} = {summary_rec['overall_accuracy']} ===")
    log(f"结果文件: {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
