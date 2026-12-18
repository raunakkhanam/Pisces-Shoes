#!/usr/bin/env bash
#
# PISCES deployment script
# Usage (on the server, as the 'pisces' user):
#   ~/apps/pisces/deploy/deploy.sh                 # full deploy
#   ~/apps/pisces/deploy/deploy.sh --backend       # backend only
#   ~/apps/pisces/deploy/deploy.sh --frontend      # storefront + admin only
#   ~/apps/pisces/deploy/deploy.sh --no-pull       # skip git pull (deploy working tree)
#   ~/apps/pisces/deploy/deploy.sh --rollback      # restore previous build + commit
#
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/apps/pisces}"
PM2_APP="pisces-api"
HEALTH_URL="http://127.0.0.1:5055/homepage"
BRANCH="${BRANCH:-main}"

RED=$'\033[0;31m'; GRN=$'\033[0;32m'; YLW=$'\033[1;33m'; BLU=$'\033[0;34m'; NC=$'\033[0m'
log()  { echo "${BLU}==>${NC} $*"; }
ok()   { echo "${GRN}  OK${NC} $*"; }
warn() { echo "${YLW}  !!${NC} $*"; }
die()  { echo "${RED}FAILED:${NC} $*" >&2; exit 1; }

DO_BACKEND=1; DO_FRONTEND=1; DO_PULL=1; DO_ROLLBACK=0
for arg in "$@"; do
  case "$arg" in
    --backend)  DO_FRONTEND=0 ;;
    --frontend) DO_BACKEND=0 ;;
    --no-pull)  DO_PULL=0 ;;
    --rollback) DO_ROLLBACK=1 ;;
    -h|--help)  sed -n '2,12p' "$0"; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

# Node 22 lives under nvm for this user; cron/non-login shells need it sourced.
export NVM_DIR="$HOME/.nvm"
# shellcheck disable=SC1090
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null
command -v node >/dev/null || die "node not found (is nvm installed for this user?)"
command -v pm2  >/dev/null || die "pm2 not found"

cd "$APP_DIR" || die "no app dir at $APP_DIR"

# ---------------------------------------------------------------- rollback
if [ "$DO_ROLLBACK" = 1 ]; then
  log "Rolling back"
  for app in Frontend Admin-Frontend; do
    if [ -d "$APP_DIR/$app/dist.prev" ]; then
      rm -rf "$APP_DIR/$app/dist.broken" 2>/dev/null || true
      [ -d "$APP_DIR/$app/dist" ] && mv "$APP_DIR/$app/dist" "$APP_DIR/$app/dist.broken"
      mv "$APP_DIR/$app/dist.prev" "$APP_DIR/$app/dist"
      ok "$app restored"
    else
      warn "$app: no previous build to restore"
    fi
  done
  if [ -f "$APP_DIR/.deploy_prev_commit" ]; then
    git reset --hard "$(cat "$APP_DIR/.deploy_prev_commit")" >/dev/null
    ok "code reset to $(git rev-parse --short HEAD)"
  fi
  pm2 reload "$PM2_APP" --update-env >/dev/null 2>&1 || pm2 restart "$PM2_APP" >/dev/null
  ok "backend reloaded"
  echo "${GRN}Rollback complete.${NC}"; exit 0
fi

# ------------------------------------------------------------ sanity check
log "Pre-flight checks"
[ -f "$APP_DIR/Backend/.env" ] || die "Backend/.env is missing — refusing to deploy"
for app in Frontend Admin-Frontend; do
  [ -f "$APP_DIR/$app/.env" ] || warn "$app/.env missing — build may use wrong API URL"
done
ok "env files present"

git rev-parse --short HEAD > "$APP_DIR/.deploy_prev_commit"
ok "current commit recorded: $(cat "$APP_DIR/.deploy_prev_commit")"

# -------------------------------------------------------------- pull code
if [ "$DO_PULL" = 1 ]; then
  log "Pulling $BRANCH"
  git fetch --all --quiet
  if ! git diff --quiet || ! git diff --cached --quiet; then
    warn "local changes present — stashing them"
    git stash push -u -m "deploy-autostash-$(date +%s)" >/dev/null || true
  fi
  git checkout "$BRANCH" --quiet
  git reset --hard "origin/$BRANCH" --quiet
  ok "now at $(git rev-parse --short HEAD) — $(git log -1 --pretty=%s)"
fi

# ---------------------------------------------------------------- backend
if [ "$DO_BACKEND" = 1 ]; then
  log "Backend: installing dependencies"
  cd "$APP_DIR/Backend"
  npm install --omit=dev --no-audit --no-fund >/tmp/pisces_be_install.log 2>&1 \
    || { tail -20 /tmp/pisces_be_install.log; die "backend npm install failed"; }
  ok "dependencies installed"

  log "Backend: reloading $PM2_APP"
  if pm2 describe "$PM2_APP" >/dev/null 2>&1; then
    pm2 reload "$PM2_APP" --update-env >/dev/null
  else
    pm2 start "$APP_DIR/ecosystem.config.js" >/dev/null
  fi

  log "Backend: health check"
  healthy=0
  for i in $(seq 1 15); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$HEALTH_URL" 2>/dev/null || echo 000)
    if [ "$code" = "200" ]; then healthy=1; ok "API healthy (HTTP 200 after ${i}s)"; break; fi
    sleep 1
  done
  [ "$healthy" = 1 ] || { pm2 logs "$PM2_APP" --lines 25 --nostream; die "API did not become healthy — run with --rollback"; }
fi

# --------------------------------------------------------------- frontends
build_app() {
  local name="$1" dir="$APP_DIR/$1"
  log "$name: installing dependencies"
  cd "$dir"
  npm install --no-audit --no-fund >"/tmp/pisces_${name}_install.log" 2>&1 \
    || { tail -20 "/tmp/pisces_${name}_install.log"; die "$name npm install failed"; }

  log "$name: building"
  # Build to a staging dir so a failed build can never take the live site down.
  rm -rf "$dir/dist.new"
  if ! npm run build -- --outDir dist.new --emptyOutDir >"/tmp/pisces_${name}_build.log" 2>&1; then
    tail -25 "/tmp/pisces_${name}_build.log"
    rm -rf "$dir/dist.new"
    die "$name build failed — live site untouched"
  fi
  [ -f "$dir/dist.new/index.html" ] || { rm -rf "$dir/dist.new"; die "$name build produced no index.html"; }

  # Atomic-ish swap, keeping the previous build for --rollback
  rm -rf "$dir/dist.prev"
  [ -d "$dir/dist" ] && mv "$dir/dist" "$dir/dist.prev"
  mv "$dir/dist.new" "$dir/dist"
  chmod -R a+rX "$dir/dist"
  ok "$name deployed ($(du -sh "$dir/dist" | cut -f1))"
}

if [ "$DO_FRONTEND" = 1 ]; then
  build_app "Frontend"
  build_app "Admin-Frontend"
fi

# ----------------------------------------------------------------- summary
log "Verifying live site"
for host in piscesshoes.in admin.piscesshoes.in; do
  for path in / /api/homepage; do
    code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$host:443:127.0.0.1" "https://$host$path" || echo 000)
    printf '   %-24s %-14s -> %s\n' "$host" "$path" "$code"
  done
done

pm2 save >/dev/null 2>&1 || true
echo
echo "${GRN}Deploy complete.${NC}  commit $(git rev-parse --short HEAD) — $(git log -1 --pretty=%s)"
echo "Roll back with: $0 --rollback"
