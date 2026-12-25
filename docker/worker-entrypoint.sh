#!/bin/sh
# Start a virtual display, then the worker. Exits non-zero (and lets Docker restart it) if either process dies.
set -eu
if [ "${#WORKER_TOKEN}" -lt 32 ]; then echo "WORKER_TOKEN must be at least 32 characters; run npm run vm:up (it writes .env)." >&2; exit 64; fi
rm -f /tmp/.X99-lock
# A recreated container has a new hostname; Chromium would treat the old profile lock as another machine's and refuse to start.
PROFILE="${WORKER_BROWSER_PROFILE:-/home/worker/worker-browser-profile}"
rm -f "$PROFILE"/SingletonLock "$PROFILE"/SingletonCookie "$PROFILE"/SingletonSocket
SCREENS="${WORKER_ROOT:-/home/worker/worker-files}/screens"
prune() { if [ -d "$SCREENS" ]; then find "$SCREENS" -type f -mtime +0 -delete 2>/dev/null || true; fi; }
prune
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &
XVFB=$!
for i in 1 2 3 4 5 6 7 8 9 10; do xdpyinfo -display :99 >/dev/null 2>&1 && break; sleep 0.5; done
xsetroot -display :99 -solid '#0d0d24' 2>/dev/null || true   # calm navy desktop instead of pure black
node /opt/worker/server.js &
NODE=$!
trap 'kill $NODE $XVFB 2>/dev/null || true; exit 0' TERM INT
# dash has no `wait -n`, so poll both pids.
tick=0
while kill -0 "$XVFB" 2>/dev/null && kill -0 "$NODE" 2>/dev/null; do
  sleep 2
  tick=$((tick + 1))
  if [ $((tick % 1800)) -eq 0 ]; then prune; fi   # about hourly
done
if kill -0 "$NODE" 2>/dev/null; then echo "Xvfb died; stopping the worker so Docker restarts the container" >&2; else echo "worker exited" >&2; fi
kill $NODE $XVFB 2>/dev/null || true
exit 1
