#!/usr/bin/env bash
# GalmaDesk signaling server, simple install for a private network (LAN, VPN, Tailscale...).
# Runs only the server in Docker, on plain ws:// port 42562: no domain, no TLS proxy, no TURN relay.
# For a server on the public Internet use docker/docker-compose.yml instead (docs/SELF-HOSTING.es.md).
#
# Usage (on the server, Linux):   bash install-server-simple.sh <address-the-devices-will-dial>
# Example:                        bash install-server-simple.sh 100.90.19.67
set -euo pipefail

ADDR="${1:-}"
# Optional second argument: a public host name that also reaches this server, e.g. the
# https name Tailscale Funnel gives the machine (machine.tailnet.ts.net).
PUBLIC_HOST="${2:-}"
# STUN lets two devices on different networks find a direct path. Empty = none.
STUN_URLS="${GALMADESK_STUN_URLS-stun:stun.l.google.com:19302}"
PORT="${GALMADESK_PORT:-42562}"
if [ -z "$ADDR" ]; then
  echo "Usage: bash $0 <IP or host name the devices will use to reach this server>" >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is not installed. Installing it with the distribution's package..."
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update && sudo apt-get install -y docker.io git
  else
    echo "Install Docker and git first, then run this script again." >&2
    exit 1
  fi
fi
command -v git >/dev/null 2>&1 || sudo apt-get install -y git

SRC="${GALMADESK_SRC:-$HOME/galmadesk}"
if [ -d "$SRC/.git" ]; then
  git -C "$SRC" pull --ff-only
else
  git clone --depth 1 https://github.com/gusseo20-glitch/galmadesk "$SRC"
fi

DOCKER="env DOCKER_BUILDKIT=1 docker"
docker info >/dev/null 2>&1 || DOCKER="sudo env DOCKER_BUILDKIT=1 docker"

NAMES="$ADDR:$PORT"
HOPS=0
if [ -n "$PUBLIC_HOST" ]; then
  # Reached only through the reverse proxy on this machine (Tailscale Funnel...): listen on
  # loopback alone, and take each client's address from the header the proxy adds, so the
  # per-address limits apply to the real clients and not to the proxy as a whole.
  NAMES="$PUBLIC_HOST"
  PUBLISH="-p 127.0.0.1:$PORT:42562"
  HOPS=1
elif printf '%s' "$ADDR" | grep -Eq '^[0-9]+(\.[0-9]+){3}$'; then
  # Listen only on the private address given, not on every interface of the machine.
  PUBLISH="-p $ADDR:$PORT:42562 -p 127.0.0.1:$PORT:42562"
else
  PUBLISH="-p $PORT:42562"
fi

$DOCKER build -f "$SRC/docker/Dockerfile" -t galmadesk-server:local "$SRC"
$DOCKER rm -f galmadesk-server >/dev/null 2>&1 || true
$DOCKER run -d --name galmadesk-server --restart unless-stopped \
  $PUBLISH \
  -v galmadesk-registry:/data \
  -e GALMADESK_PUBLIC_NAMES="$NAMES" \
  -e GALMADESK_TRUSTED_PROXY_HOPS="$HOPS" \
  -e GALMADESK_STUN_URLS="$STUN_URLS" \
  galmadesk-server:local

sleep 3
if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo
  echo "GalmaDesk server is running."
  if [ -n "$PUBLIC_HOST" ]; then
    echo "In every device (Ajustes > Red, or the first-run screen) use:  wss://$PUBLIC_HOST/ws"
  else
    echo "In every device (Ajustes > Red, or the first-run screen) use:  ws://$ADDR:$PORT/ws"
  fi
else
  echo "The server did not answer on port $PORT. Logs:" >&2
  $DOCKER logs --tail 30 galmadesk-server >&2 || true
  exit 1
fi
