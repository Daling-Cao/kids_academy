#!/bin/bash
# Deploys origin/main on the VPS if there is something new and its CI passed.
# Meant for cron, see "每周自动更新" in DEPLOY.md. Never rolls back by itself.
#
# Settings (environment variables): APP_DIR, BACKUP_DIR, KEEP_BACKUPS,
# MARK_FILE, CI_RUNS_URL, HEALTH_URL.

export HOME="${HOME:-/root}"
# cron starts with a minimal PATH; node, npm and pm2 come from nvm.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

set -Eeuo pipefail

APP_DIR="${APP_DIR:-/var/www/kids-academy}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/kids-academy}"
KEEP_BACKUPS="${KEEP_BACKUPS:-8}"
# The last commit that was deployed completely. HEAD is not enough: after a
# failed build it already points at the new commit.
MARK_FILE="${MARK_FILE:-$HOME/.kids-academy-deployed}"
CI_RUNS_URL="${CI_RUNS_URL:-https://api.github.com/repos/Daling-Cao/kids_academy/actions/workflows/ci.yml/runs}"

log() { echo "[$(date '+%F %T')] $*"; }
die() { trap - ERR; log "❌ $*"; exit 1; }

# Prints the result of the newest CI run for a commit: success, failure, in_progress, none …
ci_result() {
  curl -fsS --retry 3 --max-time 30 "$CI_RUNS_URL?head_sha=$1&branch=main&event=push" | node -e '
    let s = "";
    process.stdin.on("data", d => (s += d)).on("end", () => {
      const run = JSON.parse(s).workflow_runs.find(r => r.head_sha === process.argv[1]);
      console.log(run ? run.conclusion || run.status : "none");
    });' "$1"
}

# A plain cp would miss recent writes that are still in database.sqlite-wal.
backup_database() {
  local file="$BACKUP_DIR/weekly_$(date +%Y%m%d_%H%M%S).sqlite"
  mkdir -p "$BACKUP_DIR"
  (umask 077; node -e '
    const Database = require("better-sqlite3");
    const [file] = process.argv.slice(1);
    (async () => {
      await new Database("database.sqlite", { fileMustExist: true }).backup(file);
      const check = new Database(file).pragma("integrity_check", { simple: true });
      if (check !== "ok") throw new Error("backup is damaged: " + check);
    })().catch(e => { console.error(e.message); process.exit(1); });' "$file")
  log "✅ 数据库已备份：$file"
}

# Only touches this script's own backups; the names sort by date.
delete_old_backups() {
  local files=("$BACKUP_DIR"/weekly_*.sqlite) i
  for ((i = 0; i < ${#files[@]} - KEEP_BACKUPS; i++)); do
    rm -f -- "${files[i]}"
    log "已删除旧备份：${files[i]}"
  done
}

# The API answers 401 without a login. The home page would not do: Nginx
# serves it even while the backend is down.
check_health() {
  local port url code=000 i
  port=$(sed -n 's/^PORT=["'\'']\{0,1\}\([0-9]\{1,\}\).*/\1/p' .env 2>/dev/null | tail -n 1 || true)
  url="${HEALTH_URL:-http://127.0.0.1:${port:-3000}/api/student/buildings/1}"
  for i in {1..15}; do
    sleep 2
    code=$(curl -s -o /dev/null --max-time 5 -w '%{http_code}' "$url" || true)
    [ "$code" = 401 ] && return 0
  done
  die "重启后后端没有正常响应（HTTP $code），请查看 pm2 logs kids-academy"
}

main() {
  local new ci
  [[ "$KEEP_BACKUPS" =~ ^[1-9][0-9]*$ ]] || die "KEEP_BACKUPS 必须是正整数"
  cd "$APP_DIR"
  [ "$(git branch --show-current)" = main ] || die "当前不在 main 分支"

  git fetch -q origin main
  new=$(git rev-parse origin/main)
  if [ -f "$MARK_FILE" ] && [ "$(cat "$MARK_FILE")" = "$new" ]; then
    log "没有更新（${new:0:7}）"
    return 0
  fi

  if ! git diff --quiet HEAD; then
    git status --short --untracked-files=no
    die "服务器上有未提交的改动，没有部署"
  fi

  ci=$(ci_result "$new" 2>/dev/null) || die "无法从 GitHub 读取 ${new:0:7} 的 CI 结果，没有部署"
  [ "$ci" = success ] || die "${new:0:7} 的 CI 没有通过（$ci），没有部署"

  log "🚀 开始部署 ${new:0:7}"
  backup_database
  delete_old_backups
  git merge -q --ff-only "$new"
  npm ci --include=dev
  npm run build
  pm2 restart kids-academy
  check_health
  echo "$new" > "$MARK_FILE"
  log "✅ 部署完成 ${new:0:7}"
}

on_error() { log "❌ 部署失败（第 $1 行：${2%%$'\n'*}）"; }
trap 'on_error "$LINENO" "$BASH_COMMAND"' ERR
# One line, so bash has read everything before the merge replaces this file.
main; exit
