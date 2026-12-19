#!/usr/bin/env bash
set -euo pipefail

HOST="${HOST:-http://127.0.0.1:8000}"
USERS="${USERS:-20}"
SPAWN_RATE="${SPAWN_RATE:-5}"
RUN_TIME="${RUN_TIME:-30s}"

if ! command -v locust >/dev/null 2>&1; then
  echo "locust is not installed. Install with: pip install locust"
  exit 1
fi

echo "Running DropLink Locust benchmark against $HOST ($USERS users, $RUN_TIME)..."
locust -f tests/load/locustfile.py \
  --headless \
  --host "$HOST" \
  -u "$USERS" \
  -r "$SPAWN_RATE" \
  -t "$RUN_TIME" \
  --only-summary
