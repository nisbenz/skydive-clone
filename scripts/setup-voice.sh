#!/usr/bin/env bash
# One-command cross-platform offline Whisper setup for Linux & macOS (zero API keys)
set -euo pipefail

VENV_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/skyline/voice-venv"
echo "Setting up Skyline 100% offline local voice (faster-whisper) in $VENV_DIR..."

if command -v uv >/dev/null 2>&1; then
  uv venv --python 3.11 "$VENV_DIR"
  uv pip install --python "$VENV_DIR/bin/python" faster-whisper
else
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip faster-whisper
fi

echo "Pre-warming base.en model..."
printf '{"id":1,"cmd":"ping"}\n' | "$VENV_DIR/bin/python" "$(dirname "$0")/whisper_daemon.py" --model base.en
echo "Skyline local offline voice ready!"
