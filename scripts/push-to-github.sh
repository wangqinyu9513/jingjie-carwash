#!/usr/bin/env bash
#
# 把本项目推送到 GitHub
#
# 用法：
#   ./scripts/push-to-github.sh <你的GitHub用户名> <仓库名> [分支名]
#
# 例：./scripts/push-to-github.sh zhangsan jingjie-carwash main
#
# 前置条件（脚本会自检）：
#   1. 已登录 GitHub：gh auth login
#      或在 GitHub 网页上手动创建空仓库后，用 https 方式 push（会提示输入 token）
#   2. 本地已完成过至少一次 git commit
#
# 说明：本脚本只做「推送」，不会替你注册 GitHub 账号。

set -euo pipefail

USER_NAME="${1:-}"
REPO_NAME="${2:-jingjie-carwash}"
BRANCH="${3:-main}"

if [ -z "$USER_NAME" ]; then
  cat <<'EOF'
用法：./scripts/push-to-github.sh <GitHub用户名> [仓库名] [分支名]

先确认你已完成：
  1. 注册 GitHub 账号
  2. 执行 gh auth login 完成登录（或用 https token 方式）
EOF
  exit 1
fi

cd "$(dirname "$0")/.."

echo "==> 检查本地仓库状态"
if [ ! -d .git ]; then
  echo "✗ 当前目录不是 git 仓库"
  exit 1
fi
if ! git rev-parse HEAD >/dev/null 2>&1; then
  echo "✗ 还没有任何提交，请先 git add -A && git commit"
  exit 1
fi

echo "==> 检查 GitHub 登录态"
if ! command -v gh >/dev/null 2>&1; then
  echo "! 未安装 gh CLI，将使用普通 git 推送方式"
  HAS_GH=0
else
  if gh auth status >/dev/null 2>&1; then
    HAS_GH=1
    echo "✓ 已登录 gh"
  else
    HAS_GH=0
    echo "! gh 未登录，将使用普通 git 推送方式（需要 token）"
  fi
fi

REMOTE_URL="https://github.com/${USER_NAME}/${REPO_NAME}.git"

echo "==> 创建远程仓库（如果不存在）"
if [ "$HAS_GH" = "1" ]; then
  if gh repo view "${USER_NAME}/${REPO_NAME}" >/dev/null 2>&1; then
    echo "  仓库已存在，直接推送"
  else
    echo "  创建仓库 ${USER_NAME}/${REPO_NAME}"
    # 不加 --add-readme，避免远程多一个提交造成历史分叉
    gh repo create "${USER_NAME}/${REPO_NAME}" --public --description "净界自助洗车 · 微信小程序" || true
  fi
else
  echo "  请先在 https://github.com/new 手动创建空仓库 ${REPO_NAME}（不要勾选 README）"
  read -r -p "  创建完成后按回车继续..." _
fi

echo "==> 配置 remote"
if git remote | grep -q '^origin$'; then
  git remote set-url origin "$REMOTE_URL"
else
  git remote add origin "$REMOTE_URL"
fi

CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$CURRENT_BRANCH" != "$BRANCH" ]; then
  echo "==> 当前分支 $CURRENT_BRANCH，重命名为 $BRANCH"
  git branch -M "$BRANCH"
fi

echo "==> 推送"
git push -u origin "$BRANCH"

echo ""
echo "✓ 完成"
echo "  仓库地址：https://github.com/${USER_NAME}/${REPO_NAME}"
