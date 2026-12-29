#!/usr/bin/env python3
"""从 tb21-full-results.jsonl 确定性重算 error 归因报告。

起因：tb21-error-attribution.json 曾是一次性手写快照，常驻评测 workflow 每轮追加
新 trial 后报告即与现实漂移，导致 external:benchmark 门禁与 npm test 连锁失败。
本脚本与 examples/external-benchmark-check.ts 使用同一口径重算报告，供回写流程同步调用。
只描述测量状态，不改 external-results.json / verdict / L4。
"""
import json
import os
from collections import Counter
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESULT_REL = "data/bench/external/tb21-full-results.jsonl"
ATTR_REL = "data/bench/external/tb21-error-attribution.json"
RESULT = os.path.join(ROOT, RESULT_REL)
ATTR = os.path.join(ROOT, ATTR_REL)

MEANING = {
    "prepare-fail": (
        "任务镜像准备失败（docker pull/build/依赖解析），发生在 bro2 执行之前，与 harness/模型能力无关",
        "修镜像/换源/跳过无判别力任务",
    ),
    "provider-error": (
        "模型端点层错误（限流/下线/超时）",
        "换端点/退避，禁止当作能力结论",
    ),
    "timeout": ("单 trial 超时，未完成官方 verifier 判分", "检查端点延迟与超时配置，禁止当作能力结论"),
    "verifier-fail": ("官方 verifier 执行异常", "核对任务判分器与镜像，禁止当作能力结论"),
    "cancelled": ("trial 被取消", "保留归因，不计入能力分母"),
}


def main() -> None:
    with open(RESULT, encoding="utf-8") as f:
        rows = [json.loads(l) for l in f if l.strip()]
    ok = [r for r in rows if r.get("status") == "ok"]
    errs = [r for r in rows if r.get("status") == "error"]
    passed = sum(1 for r in ok if r.get("reward") == 1)
    err_counts = Counter(r.get("err") or "?" for r in errs)
    attribution = {}
    for k, n in sorted(err_counts.items()):
        meaning, action = MEANING.get(k, ("未分类基础设施/执行错误", "先归因再决定是否计入能力分母"))
        attribution[k] = {"count": n, "meaning": meaning, "action": action}
    tasks_with_ok = sorted({r.get("task") or "?" for r in ok})
    out = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "generatedFrom": RESULT_REL,
        "statusCounts": {"ok": len(ok), "error": len(errs), "total": len(rows)},
        "okPassed": passed,
        "okPassedRate": round(passed / len(ok), 4) if ok else 0,
        "errCounts": dict(sorted(err_counts.items())),
        "attribution": attribution,
        "tasksWithOk": tasks_with_ok,
        "verdict": (
            f"not-proven — L4 not-achieved；有效样本 {len(ok)} 条（通过 {passed}），"
            f"远低于统计功效下限；error {len(errs)} 已归因，不构成能力结论；不写 external-results.json"
        ),
        "honesty": [
            "只数 status=ok 为有效样本；error 一律不进分母",
            "prepare-fail 发生在任务准备阶段，不是 bro2 执行失败",
            "本归因只说明测量状态，不提升能力水位、不改 verdict",
            "由 examples/tb21-error-attribution.py 从结果文件确定性重算，禁止手写漂移",
        ],
    }
    with open(ATTR, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"error 归因已重算：总 {len(rows)} | ok={len(ok)} (通过 {passed}) | error={len(errs)} | {dict(err_counts)}")


if __name__ == "__main__":
    main()
