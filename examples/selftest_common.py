#!/usr/bin/env python3
"""
公开基准自测公共基础设施（bro2 自跑自测，非第三方复核）

被 gaia-selftest.py / tau-selftest.py / swebench-local-selftest.py 复用：
  - 资产下载 + SHA256 校验 + 缓存（防止数据漂移，保证可复现）
  - kilo 网关真实端点调用（OpenAI 兼容，429/5xx 指数退避）
  - 逐 trial 证据落隔离区 JSONL + 末行 summary

红线（与 docs/CAPABILITY-POSITION.md 一致）：
  - 自跑自测，非第三方复核；结果只写 data/bench/external/*，绝不进 external-results.json；
  - 不因本测试改变 L4 / verdict；不可对标公开榜单。
"""
from __future__ import annotations

import hashlib
import json
import time
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "bench" / "external" / ".selftest-cache"
API_BASE = "https://api.kilo.ai/api/gateway/v1"
# 唯一实测稳定的免 key toolcall 模型（2026-12-20 复核：550B 已 DEGRADED，
# deepseek/qwen 404，gpt-oss 超时）。可用 --model 覆盖。
DEFAULT_MODEL = "upstage/solar-mini-4-5-free"
UA = "bro2-bench-selftest/1.0"


def log(tag: str, msg: str) -> None:
    print(f"[{tag}] {msg}", flush=True)


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fetch(url: str, dest: Path, expect: str | None, tag: str, retries: int = 4) -> Path:
    """下载到 dest，校验 SHA256；已存在且校验通过则复用。"""
    if dest.exists() and dest.stat().st_size > 0:
        if expect is None or sha256(dest) == expect:
            return dest
        dest.unlink()
    last: Exception | None = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=90) as r:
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
            log(tag, f"下载重试 {i+1}/{retries}: {repr(e)[:160]}")
            time.sleep(2 ** i)
    raise RuntimeError(f"下载失败: {url} -> {last}")


def call_kilo(
    model: str,
    messages: list[dict],
    tools: list[dict] | None = None,
    timeout: int = 180,
    retries: int = 4,
    max_tokens: int = 1600,
    tag: str = "kilo",
) -> dict:
    """调用 kilo chat/completions，返回解析 JSON。对 429/5xx/超时指数退避。"""
    import urllib.error

    body: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "max_tokens": max_tokens,
    }
    if tools:
        body["tools"] = tools
        body["tool_choice"] = "auto"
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
    raise RuntimeError(f"kilo 调用重试 {retries} 次失败: {last}")


def append_jsonl(path: Path, rec: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def accuracy(pass_n: int, total: int) -> float:
    return round(pass_n / total, 4) if total else 0.0
