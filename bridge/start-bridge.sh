#!/bin/sh
# Runs the radio bridge on Linux or a Mac, without Docker. Press Ctrl+C to stop it.
#   sh start-bridge.sh [--list] [--config FILE]
cd "$(dirname "$0")" || exit 1
[ -e .env ] || { echo ".env is missing: copy .env.example to .env and fill it in"; exit 1; }
[ -e config.toml ] || { echo "config.toml is missing: copy config.example.toml to config.toml"; exit 1; }
if [ ! -e .venv/ready ]; then
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || { echo "Python 3.11 or later is needed"; exit 1; }
  echo "Setting up Python, this happens once..."
  python3 -m venv .venv && .venv/bin/python -m pip install -q -r requirements.txt && touch .venv/ready || exit 1
fi
exec .venv/bin/python bridge.py "$@"
