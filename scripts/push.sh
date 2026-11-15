#!/usr/bin/env bash
# =============================================================
# 一键推送到 GitHub：wangqinyu9513/jingjie-carwash
# 用法：
#   1. 先拿到 Personal Access Token（Contents: Read and write）
#   2. 把你的 GitHub 用户名和邮箱填到下面两行
#   3. chmod +x push.sh && ./push.sh
# =============================================================
set -euo pipefail

GITHUB_USER="wangqinyu9513"
GITHUB_EMAIL="你的GitHub注册邮箱@example.com"     # ← 改成你的邮箱
GITHUB_TOKEN=""                                  # ← 留空则运行时提示输入（推荐，不落盘）
REPO_URL="https://github.com/${GITHUB_USER}/jingjie-carwash.git"

cd "$(dirname "$0")"

echo "▶ 1/5 检查当前目录"
[ -f project.config.json ] && echo "  ✓ 进入项目目录：$(pwd)" || { echo "  ✗ 这里不是项目根目录"; exit 1; }

echo "▶ 2/5 校验提交身份"
git config user.name  "$GITHUB_USER"
git config user.email "$GITHUB_EMAIL"
# 把历史提交的作者统一改成你（避免 GitHub 上不显示头像归属）
if [ "$(git log -1 --format='%ae')" != "$GITHUB_EMAIL" ]; then
  echo "  → 重写历史提交作者为 ${GITHUB_USER} <${GITHUB_EMAIL}>"
  git rebase --root --exec "git commit --amend --no-edit --reset-author" >/dev/null 2>&1 || true
fi
echo "  ✓ 作者：$(git log -1 --format='%an <%ae>')"

echo "▶ 3/5 绑定远程"
git remote remove origin 2>/dev/null || true
git remote add origin "$REPO_URL"
echo "  ✓ origin = $REPO_URL"

echo "▶ 4/5 推送 master"
if [ -z "$GITHUB_TOKEN" ]; then
  # 用 credential helper 从终端读一次，不写进 .git/config
  PUSH_URL="https://${GITHUB_USER}@github.com/${GITHUB_USER}/jingjie-carwash.git"
  git push -u "$PUSH_URL" master
else
  git push -u "https://${GITHUB_USER}:${GITHUB_TOKEN}@github.com/${GITHUB_USER}/jingjie-carwash.git" master
fi

echo "▶ 5/5 校验"
git remote set-url origin "$REPO_URL"   # 抹掉可能残留的 token
git ls-remote --heads origin
echo "✓ 完成：https://github.com/${GITHUB_USER}/jingjie-carwash"
