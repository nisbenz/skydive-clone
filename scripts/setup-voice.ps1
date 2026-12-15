# One-command Windows offline Whisper setup for Skyline (zero API keys)
$ErrorActionPreference = "Stop"
$VenvDir = Join-Path $env:USERPROFILE ".config\skyline\voice-venv"
Write-Host "Setting up Skyline 100% offline local voice (faster-whisper) in $VenvDir..."

if (Get-Command uv -ErrorAction SilentlyContinue) {
  uv venv --python 3.11 $VenvDir
  uv pip install --python "$VenvDir\Scripts\python.exe" faster-whisper
} else {
  python -m venv $VenvDir
  & "$VenvDir\Scripts\pip.exe" install --upgrade pip faster-whisper
}

Write-Host "Skyline local offline voice ready on Windows!"
