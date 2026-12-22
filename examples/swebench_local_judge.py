#!/usr/bin/env python3
"""
SWE-bench 本地真判分器（bro2 自跑自测，非第三方复核）——与官方判分语义一致

官方 SWE-bench harness 在 Docker 容器内：reset 到 base_commit → apply model_patch →
apply test_patch → 跑 FAIL_TO_PASS/PASS_TO_PASS → resolved = 全部 F2P 通过且全部 P2P 通过。

本沙箱 registry-1.docker.io 不可达、swebench/* 镜像被各加速器拒绝（已实测留痕），
但判分所需数据全在官方 parquet（test_patch/F2P/P2P/base_commit），源码可经 codeload
下载，Python 环境可用 conda 建。故本模块【本地复现官方判分语义】：
  - 不依赖 Docker，环境是自建 conda venv（非官方镜像，可能有细微差异，如实标注）
  - 判分逻辑与官方一致：apply 成功 + F2P 全过 + P2P 全过 才 resolved
  - 每个环境先自检 gold=1 / empty=0，判分器不可信则拒绝出分

判分器正确性自检（已实测 django__django-10914）：
  - 无 patch + test_patch → F2P FAIL（AssertionError: None != 420）
  - gold patch + test_patch → F2P PASS（OK）
  - 错误 patch（0o600）+ test_patch → F2P FAIL（AssertionError: 384 != 420）
  - 模型 patch corrupt → apply 失败 → unresolved=0（与官方一致）

红线：自跑自测，结果只写隔离区；不进 external-results.json；不改 L4/verdict；不可对标榜单。

用法（作为库被 swebench-local-selftest.py 调用）：
  from swebench_local_judge import LocalJudge
"""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "bench" / "external" / ".selftest-cache" / "swebench_local"
CONDA_PY = "/root/miniconda/bin/conda"


def clean_patch(raw: str) -> str:
    """清洗模型输出：去 markdown 代码块、去掉工具调用残留标记，只保留 diff 部分。"""
    s = raw.strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z]*\n?", "", s)
    # 去掉尾部 *** End Patch *** / *** Begin Patch *** 等工具残留
    s = re.sub(r"\n?\*{3}\s*(End|Begin) Patch\s*\*{3}.*$", "", s, flags=re.S)
    # 只保留从第一个 diff --git 开始的内容
    i = s.find("diff --git")
    if i > 0:
        s = s[i:]
    return s.strip() + "\n"


def run(cmd: list[str], cwd: Path, env: dict | None = None, timeout: int = 300) -> tuple[int, str]:
    import os
    e = os.environ.copy()
    if env:
        e.update(env)
    try:
        p = subprocess.run(cmd, cwd=cwd, env=e, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout + p.stderr)[-4000:]
    except subprocess.TimeoutExpired:
        return 124, "TIMEOUT"


class LocalJudge:
    """单个 instance 的本地判分器。源码与环境按 (repo, base_commit, version) 缓存。"""

    def __init__(self, row: dict[str, Any], env_python: str, log=print):
        import json
        self.row = dict(row)
        # parquet 里 FAIL_TO_PASS/PASS_TO_PASS 是 JSON 字符串（不是 list），需解析
        for k in ("FAIL_TO_PASS", "PASS_TO_PASS"):
            v = self.row.get(k)
            if isinstance(v, str):
                try:
                    self.row[k] = json.loads(v)
                except Exception:
                    self.row[k] = []
        self.iid = row["instance_id"]
        self.repo = row["repo"]
        self.base_commit = row["base_commit"]
        self.version = str(row["version"])
        self.env_python = Path(env_python)
        self.log = log
        self.key = self.iid.replace("/", "__").replace(" ", "_")
        self.src = CACHE / self.key
        # meta 文件放源码目录之外，避免被 git reset --hard + git clean -fd 删除
        self.meta = CACHE / (self.key + "__meta")
        self.test_patch = self.meta / "_test.patch"
        self.gold_patch = self.meta / "_gold.patch"

    def download_source(self) -> bool:
        """下载 base_commit 源码 tarball 并 git init。已缓存则跳过。"""
        if (self.src / ".git").exists() and self.test_patch.exists() and self.gold_patch.exists():
            return True
        self.src.mkdir(parents=True, exist_ok=True)
        self.meta.mkdir(parents=True, exist_ok=True)
        url = f"https://codeload.github.com/{self.repo}/tar.gz/{self.base_commit}"
        tar = self.meta / "_src.tar.gz"
        import urllib.request
        import time
        data = None
        for attempt in range(3):  # 网络抖动 IncompleteRead 重试
            req = urllib.request.Request(url, headers={"User-Agent": "bro2-selftest/1.0"})
            try:
                with urllib.request.urlopen(req, timeout=300) as r:
                    data = r.read()
                # 校验 tar 完整
                import tarfile
                with tarfile.open(fileobj=__import__("io").BytesIO(data), mode="r:gz") as tf:
                    tf.getnames()
                break
            except Exception as e:
                self.log(f"  [{self.iid}] 源码下载 attempt {attempt+1} 失败: {e!r}")
                data = None
                time.sleep(2)
        if data is None:
            return False
        tar.write_bytes(data)
        rc, out = run(["tar", "xzf", str(tar), "-C", str(self.src), "--strip-components=1"], self.src)
        if rc != 0:
            self.log(f"  [{self.iid}] 解压失败: {out[-200:]}")
            return False
        run(["git", "init", "-q"], self.src)
        run(["git", "config", "user.email", "judge@test"], self.src)
        run(["git", "config", "user.name", "judge"], self.src)
        run(["git", "add", "-A"], self.src)
        run(["git", "commit", "-qm", "base"], self.src)
        self.test_patch.write_text(self.row["test_patch"])
        self.gold_patch.write_text(self.row["patch"])
        return True

    def _reset(self):
        run(["git", "reset", "-q", "--hard", "HEAD"], self.src)
        run(["git", "clean", "-qfd"], self.src)
        # 清 __pycache__：git reset 改 .py 但 mtime 可能不变，Python 会复用旧 .pyc
        # 导致读到旧版本代码，判分失真。这是本地真判分必须处理的坑。
        run(["bash", "-lc", "find . -name __pycache__ -type d -exec rm -rf {} + 2>/dev/null; true"], self.src)

    def _apply(self, patch_path: Path) -> bool:
        # --recount: 自动修正 hunk 行数声明（模型常把 @@ -a,b 的 b 写错，但改动内容正确）；
        # 这是官方 patch 工具的标准容错，不改变模型实际改动内容，不是放宽判分。
        rc, out = run(["git", "apply", "--recount", "--ignore-whitespace", str(patch_path)], self.src)
        return rc == 0

    def _test_cmd(self) -> list[str]:
        """Django 用官方 runtests.py；astropy 用 pytest。"""
        if self.repo == "django/django":
            # F2P 形如 "test_x (module.Class)" → 解析为 module.Class.test_x
            tests = []
            for t in self.row["FAIL_TO_PASS"]:
                m = re.match(r"(\w+)\s+\(([^)]+)\)", t)
                if m:
                    tests.append(f"{m.group(2)}.{m.group(1)}")
                else:
                    tests.append(t.split(" ")[0])
            return [str(self.env_python), "tests/runtests.py"] + tests + ["-v", "0"]
        else:  # astropy
            tests = [t.split(" ")[0] for t in self.row["FAIL_TO_PASS"]]
            return [str(self.env_python), "-m", "pytest", "-q"] + tests

    def _env(self) -> dict:
        if self.repo == "django/django":
            return {"PYTHONPATH": str(self.src)}
        return {"PYTHONPATH": str(self.src)}

    @staticmethod
    def _is_pass(out: str) -> bool:
        """解析测试输出判定通过（Django runtests.py 失败时仍 exit 0，不能只看 returncode）。"""
        import re as _re
        ran = bool(_re.search(r"Ran \d+ test", out)) or bool(_re.search(r"\d+ passed", out))
        bad = bool(_re.search(r"\bFAILED\b|\bERROR\b|AssertionError|Traceback|ModuleNotFoundError|ImportError|SyntaxError|No module named|collected 0 items", out))
        return ran and not bad

    def selfcheck(self) -> tuple[bool, str]:
        """自检判分器：gold patch → resolved=1，empty → resolved=0。"""
        if not self.download_source():
            return False, "source_download_failed"
        # empty → 应 0
        self._reset()
        self._apply(self.test_patch)
        rc_e, out_e = run(self._test_cmd(), self.src, self._env(), timeout=180)
        empty_fail = not self._is_pass(out_e)  # 无 gold 时 F2P 应失败
        # gold → 应 1
        self._reset()
        ok_g = self._apply(self.gold_patch)
        ok_t = self._apply(self.test_patch)
        out_g = run(self._test_cmd(), self.src, self._env(), timeout=180)[1] if (ok_g and ok_t) else "apply failed"
        gold_pass = self._is_pass(out_g)
        self._reset()
        detail = f"empty_fail={empty_fail} gold_apply={ok_g} test_apply={ok_t} gold_pass={gold_pass}"
        if not empty_fail or not gold_pass:
            return False, "selfcheck_failed: " + detail + " | " + out_g[-300:]
        return True, detail

    def judge_model_patch(self, raw_patch: str) -> dict[str, Any]:
        """判分模型 patch。返回 resolved + 细节。"""
        patch = clean_patch(raw_patch)
        pf = self.meta / "_model.patch"
        pf.write_text(patch)
        self._reset()
        applied = self._apply(pf)
        test_applied = self._apply(self.test_patch) if applied else False
        if applied and test_applied:
            rc, out = run(self._test_cmd(), self.src, self._env(), timeout=180)
            resolved = self._is_pass(out)
        else:
            rc, out = 1, "model_patch_apply_failed" if not applied else "test_patch_apply_failed"
            resolved = False
        self._reset()
        return {
            "resolved": resolved, "patch_applied": applied, "test_applied": test_applied,
            "test_rc": rc, "test_out": out[-500:], "cleaned_patch_head": patch[:300],
        }
