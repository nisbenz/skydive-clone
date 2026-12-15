<p align="center">
  <img src="assets/icon.svg" width="64" height="64" alt="Skyline">
</p>

<h1 align="center">Skyline</h1>

<p align="center">
  <b>Blazing-fast open-source, LLM-agnostic, real-time desktop computer-use agent inspired by OpenAI Skydive — powered by a compiled Rust core engine and a Framer × Liquid Glass floating widget.</b><br>
  Talk or type: native Wayland/X11/macOS/Windows OS control, &lt;1ms local Rust reflexes, 100% offline local Whisper voice, interactive click-through overlays, two-stage safety guardrails, and a built-in Rust MCP server.
</p>

---

## Architecture (How Skyline Works Like Skydive)

```mermaid
flowchart LR
  User["Floating Liquid Glass Widget (Voice + Text)"] <-->|"HTTP + WS :47821"| RustCore["Rust Core Engine (target/release/skyline)"]
  Voice["100% Offline Local Voice (PipeWire/PulseAudio + faster-whisper)"] --> RustCore
  MCP["Claude Code / Antigravity / Codex / Cursor (skyline mcp)"] <-->|"JSON-RPC 2.0 stdio"| RustCore
  RustCore --> Reflex["Tier 0: <1ms Rust Reflexes (URLs, Search, Apps, Scroll, Keys, Labels)"]
  RustCore --> LLMs["Tier 1/2: Pluggable LLM Router (Claude Code CLI, Gemini Live, OpenAI, Anthropic, Ollama, OpenRouter, Custom)"]
  RustCore --> Safety["2-Stage Safety Gate (Block / Confirm / Countdown / Allow)"]
  Safety --> Input["Cross-Platform Native Input (Pure-Rust Wayland Virtual Pointer+Keyboard, X11, macOS, Windows)"]
  RustCore --> Overlay["On-Demand Click-Through Overlay (Animated Cursor, SVG Shapes, Corner To-Do)"]
```

### Why It's Fast & Cross-Platform
- **7.4 MB LTO-Optimized Rust Core (`crates/skyline`)**: Handles screen capture, frame fingerprinting, `<1ms` local reflexes, two-stage safety guardrails, local VAD voice, MCP JSON-RPC 2.0 server, and HTTP/WebSocket streaming natively.
- **Pure-Rust Native Wayland Input (`wayland_input.rs`)**: Speaks `zwlr_virtual_pointer_manager_v1` and `zwp_virtual_keyboard_manager_v1` directly over the Wayland Unix socket (`<1ms` per click/move/scroll/key) — **zero `wlrctl`, zero `wtype`, zero `sudo` required on Hyprland/Sway/wlroots!**
- **Cross-Platform Desktop Backends**: Linux (Wayland/Hyprland + X11), macOS (`screencapture` + `cliclick`/`osascript`/`open`), and Windows (PowerShell/.NET + native launchers), validated by `.github/workflows/ci.yml` across Ubuntu, macOS, and Windows.
- **Single Floating Liquid Glass Widget**: Floats & pins cleanly above your dock (never tiles over your browser!). The full-screen click-through overlay mounts **on-demand only** when drawing annotations, moving the Agent Cursor, or showing the To-Do checklist.
- **Zero-API-Key Out of the Box**:
  - **100% Offline Local Voice**: PipeWire/PulseAudio capture + Rust energy VAD + warm local `faster-whisper` (`base.en`).
  - **Claude Code CLI Brain (`claude-code`)**: Auto-detected if `claude` is installed — no separate API key needed.
  - **Built-in Rust MCP Server (`skyline mcp`)**: Let Claude Code, Antigravity, Codex, or Cursor drive your desktop & overlays directly.
  - **15+ Pluggable Providers**: OpenAI, Anthropic, Google Gemini, Gemini Live, OpenAI Realtime, OpenRouter, Ollama (auto-discovered), LM Studio, vLLM, Groq, xAI, Mistral, Custom OpenAI-compatible, and Offline Demo Brain.

---

## Quick Start

### 1. Build (Rust Core + Liquid Glass UI)
```bash
npm install
npm run build:all
```

### 2. Optional: One-Command Offline Local Voice Setup
```bash
# Linux / macOS
./scripts/setup-voice.sh

# Windows (PowerShell)
.\scripts\setup-voice.ps1
```

### 3. Launch the Floating Liquid Glass Widget
```bash
npm start
# Or launch directly into the zero-key Demo Tour:
npm run start:demo
```

### 4. Plug Into Claude Code, Antigravity, Codex, or Cursor (MCP)
```bash
npm run mcp-config
# Claude Code one-liner:
claude mcp add skyline -- /absolute/path/to/skyline-clone/target/release/skyline mcp
```

### 5. Run Full Automated Verification (Zero User Interaction Required)
```bash
npm run test:rust    # Rust unit & integration tests
npm test             # TypeScript unit tests
npm run test:e2e     # Autonomous Playwright E2E suite (every button, tab, toggle, voice, MCP & Claude CLI!)
```

---

## License
MIT
