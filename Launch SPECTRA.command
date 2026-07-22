#!/bin/bash
# Double-click me in Finder to launch SPECTRA.
# Starts the synth server (if it isn't already running) and opens the browser.
# Close this Terminal window (or Ctrl+C) to stop the synth.

cd "$(dirname "$0")" || exit 1
PORT="${PORT:-3000}"
URL="http://localhost:$PORT"

# Already running? Just open the browser.
if curl -s -m 1 "$URL/api/health" 2>/dev/null | grep -q spectra-synth; then
  echo "SPECTRA is already running — opening $URL"
  open "$URL"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js was not found. Install it from https://nodejs.org and try again."
  read -r -p "Press Enter to close…"
  exit 1
fi

echo "Starting SPECTRA on $URL …"
( # open the browser once the server is up (max ~5s)
  for _ in $(seq 1 25); do
    sleep 0.2
    if curl -s -m 1 "$URL/api/health" 2>/dev/null | grep -q spectra-synth; then
      open "$URL"
      exit 0
    fi
  done
) &

exec node server.js
