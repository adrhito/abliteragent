#!/bin/sh
# One agent per data volume (compose guarantees it), so a lock left by an unclean stop (Docker killed, host crash) is always stale.
# Process ids restart from 1 in every container, so the app cannot tell a stale lock from a live one by pid alone.
rm -f /app/data/store.lock
exec node /app/src/server.js
