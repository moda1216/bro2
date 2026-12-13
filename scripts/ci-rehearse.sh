#!/usr/bin/env bash
# CI 预演：在干净 worktree（只含 git 追踪文件 + 完整历史）里跑产出物验收门禁。
# 用途：提交后、推送前本地复现 GitHub Actions「bro2 CI · 产出物验收门禁」的真实环境，
#       杜绝「工作区绿 / CI 红」（证据未入库、测试依赖本地运行时目录、账本前缀不全）三类事故。
# 用法：bash scripts/ci-rehearse.sh [ref]   默认 ref=HEAD
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
REF=${1:-HEAD}
WT=$(mktemp -d /tmp/bro2-ci-rehearse.XXXXXX)
trap 'git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true; rm -rf "$WT"' EXIT INT TERM

echo "[ci-rehearse] 创建干净 worktree @ $REF → $WT"
if ! git -C "$ROOT" worktree add --detach "$WT" "$REF" >/dev/null 2>&1; then
  echo "[ci-rehearse] ✗ worktree 创建失败（是否有未提交改动冲突？）"; exit 2
fi

echo "[ci-rehearse] 校验关键证据均已入库（git ls-files 自证）"
for f in data/eval-live-report.json data/capability-manifest.json data/plan/journal.jsonl data/plan/lessons.jsonl data/plan/adversary.jsonl; do
  if [ -f "$ROOT/$f" ] && ! git -C "$ROOT" ls-files --error-unmatch "$f" >/dev/null 2>&1; then
    echo "[ci-rehearse] ✗ 证据文件存在却未入库：$f —— CI 干净 checkout 会缺失"; exit 3
  fi
done

echo "[ci-rehearse] 运行 npm run project:status（与 CI 同命令）"
cd "$WT"
node --version
npm run project:status > /tmp/bro2-ci-rehearse.log 2>&1
RC=$?
tail -6 /tmp/bro2-ci-rehearse.log
if [ $RC -eq 0 ] && grep -q '产出物健康：所有发布门禁通过' /tmp/bro2-ci-rehearse.log; then
  echo "[ci-rehearse] ✓ 预演通过：CI 产出物验收门禁应在干净 checkout 全绿 (rc=0)"; exit 0
fi
echo "[ci-rehearse] ✗ 预演失败：CI 会红 (rc=$RC)，先修复再推送"; exit 1
