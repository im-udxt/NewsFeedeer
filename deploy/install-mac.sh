#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.newsfeedeer.agent"
PLIST_SRC="$APP_DIR/deploy/$LABEL.plist"
PLIST_DEST="$HOME/Library/LaunchAgents/$LABEL.plist"

say() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "This installer is for macOS only."

say "==> Checking prerequisites"

command -v node >/dev/null 2>&1 || fail "node is not installed. Install Node 22 or newer, for example: brew install node"
NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || fail "Node 22 or newer is required, found $(node -v)"
echo "node $(node -v) at $NODE_BIN"

command -v ollama >/dev/null 2>&1 || fail "ollama is not installed. Install it from https://ollama.com/download"
OLLAMA_BIN="$(command -v ollama)"
echo "ollama at $OLLAMA_BIN"

[ -f "$APP_DIR/.env" ] || fail "Missing $APP_DIR/.env. Copy deploy/.env.mac.example to .env and fill it in first."

RAM_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ))
echo "memory ${RAM_GB} GB"

WRITER_CHECK="$(grep -E '^OLLAMA_WRITER_MODEL=' "$APP_DIR/.env" | cut -d= -f2- | tr -d '"' || true)"
WRITER_CHECK="${WRITER_CHECK:-qwen3:8b}"
if [ "$RAM_GB" -le 8 ] && [ "${WRITER_CHECK#*:}" != "4b" ]; then
  fail "This machine has ${RAM_GB} GB of memory and OLLAMA_WRITER_MODEL is '$WRITER_CHECK'.
       A 7B or larger model will swap on this machine. Set both models to qwen3:4b in .env,
       or start from deploy/.env.mac.example which is already tuned for it."
fi

say "==> Installing dependencies"
cd "$APP_DIR"
npm ci --omit=dev >/dev/null 2>&1 || npm install --omit=dev
npm install --no-save typescript @types/node >/dev/null 2>&1
npm run build

mkdir -p "$APP_DIR/logs" "$APP_DIR/data"

say "==> Pulling models"
JUDGE_MODEL="$(grep -E '^OLLAMA_JUDGE_MODEL=' .env | cut -d= -f2- | tr -d '"' || true)"
WRITER_MODEL="$(grep -E '^OLLAMA_WRITER_MODEL=' .env | cut -d= -f2- | tr -d '"' || true)"
JUDGE_MODEL="${JUDGE_MODEL:-qwen3:4b}"
WRITER_MODEL="${WRITER_MODEL:-qwen3:8b}"

WAS_RUNNING=0
if curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1; then
  WAS_RUNNING=1
else
  "$OLLAMA_BIN" serve >/dev/null 2>&1 &
  OLLAMA_PID=$!
  for _ in $(seq 1 30); do
    curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1 && break
    sleep 1
  done
fi

"$OLLAMA_BIN" pull "$JUDGE_MODEL"
"$OLLAMA_BIN" pull "$WRITER_MODEL"

if [ "$WAS_RUNNING" -eq 0 ] && [ -n "${OLLAMA_PID:-}" ]; then
  kill "$OLLAMA_PID" 2>/dev/null || true
  echo "stopped the temporary ollama server"
fi

say "==> Installing the launchd agent"
mkdir -p "$HOME/Library/LaunchAgents"

OLLAMA_DIR="$(dirname "$OLLAMA_BIN")"
NODE_DIR="$(dirname "$NODE_BIN")"
AGENT_PATH="$NODE_DIR:$OLLAMA_DIR:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

sed -e "s|__NODE_BIN__|$NODE_BIN|g" \
    -e "s|__APP_DIR__|$APP_DIR|g" \
    -e "s|__PATH__|$AGENT_PATH|g" \
    "$PLIST_SRC" > "$PLIST_DEST"

plutil -lint "$PLIST_DEST" >/dev/null || fail "Generated plist is invalid"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DEST"
launchctl enable "gui/$(id -u)/$LABEL"

say "==> Done"
cat <<EOF

The agent is installed and will start at login.

  status   launchctl print gui/$(id -u)/$LABEL | head -20
  logs     tail -f $APP_DIR/logs/newsfeedeer.log
  stop     launchctl bootout gui/$(id -u)/$LABEL
  start    launchctl bootstrap gui/$(id -u) $PLIST_DEST
  check    cd $APP_DIR && npm run doctor

If the WhatsApp session is not linked yet, run:

  cd $APP_DIR && npm run login

EOF
