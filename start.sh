#!/bin/sh
# Firefly on macOS / Linux: ./start.sh
cd "$(dirname "$0")"
export PORT="${PORT:-9000}"
while true; do
  node server.js
  code=$?
  [ "$code" = 0 ] || [ "$code" = 2 ] && exit "$code"
  echo "Firefly stopped unexpectedly (exit $code); starting again in 5 seconds. Ctrl+C to quit."
  sleep 5
done
