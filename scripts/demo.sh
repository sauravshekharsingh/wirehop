#!/usr/bin/env bash
# Runs two WireHop peers on this machine (loopback only) and sends one
# synthetic file from Alice to Bob, with Bob accepting explicitly.
#
#   pnpm build && scripts/demo.sh [size-in-MiB]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SIZE_MIB="${1:-16}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/wirehop-demo.XXXXXX")"
cli() { node "$ROOT/apps/cli/dist/index.js" "$@"; }
field() { node -e "console.log(JSON.parse(require('fs').readFileSync('$1','utf8')).$2)"; }
checksum() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

cleanup() {
  cli --home "$WORK/alice" stop >/dev/null 2>&1 || true
  cli --home "$WORK/bob" stop >/dev/null 2>&1 || true
  wait 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

[ -f "$ROOT/apps/cli/dist/index.js" ] || { echo "Run 'pnpm build' first." >&2; exit 1; }

echo "==> Starting Alice and Bob (loopback only)"
cli start --name Alice --home "$WORK/alice" --out "$WORK/alice-received" --port 0 --log-level warn &
cli start --name Bob --home "$WORK/bob" --out "$WORK/bob-received" --port 0 --log-level warn &
for _ in $(seq 1 100); do
  [ -f "$WORK/alice/daemon.json" ] && [ -f "$WORK/bob/daemon.json" ] && break
  sleep 0.1
done
BOB_PORT="$(field "$WORK/bob/daemon.json" peerPort)"
BOB_ID="$(field "$WORK/bob/daemon.json" deviceId)"

echo "==> Alice connects to Bob by address"
cli --home "$WORK/alice" connect "127.0.0.1:$BOB_PORT"
cli --home "$WORK/alice" peers

echo "==> Creating a ${SIZE_MIB} MiB synthetic file"
dd if=/dev/urandom of="$WORK/sample.bin" bs=1048576 count="$SIZE_MIB" 2>/dev/null

echo "==> Alice offers the file; nothing is sent until Bob accepts"
cli --home "$WORK/alice" send --peer "$BOB_ID" "$WORK/sample.bin" &
SEND_PID=$!
OFFER_ID=""
for _ in $(seq 1 100); do
  OFFER_ID="$(cli --home "$WORK/bob" offers --json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const o=JSON.parse(s).find(o=>o.state==='offered');console.log(o?o.offerId:'')})")"
  [ -n "$OFFER_ID" ] && break
  sleep 0.1
done
cli --home "$WORK/bob" offers
echo "    Bob's folder before accepting: $(ls -A "$WORK/bob-received" | wc -l | tr -d ' ') file(s)"

echo "==> Bob accepts"
cli --home "$WORK/bob" accept "$OFFER_ID"
wait "$SEND_PID"

echo "==> Verifying"
SRC="$(checksum "$WORK/sample.bin")"
DST="$(checksum "$WORK/bob-received/sample.bin")"
echo "    sent     $SRC"
echo "    received $DST"
[ "$SRC" = "$DST" ] && echo "    OK: identical" || { echo "    MISMATCH" >&2; exit 1; }
