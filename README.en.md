# Viclance Learning Assistant (Viclance的无敌学习助手)

> [简体中文](./README.md) | [English](./README.en.md)

A **Chrome / Edge Manifest V3** browser extension for automated course progression on **Chaoxing (`*.chaoxing.com`)** and **Unipus (`*.unipus.cn`)**, featuring a 6-state FSM scheduler, multi-tab concurrent course execution (up to 5 courses simultaneously), sequential multi-video handling, in-video pop-up quiz solving/skipping, offline encrypted font decryption, and dual-modal self-healing.

---

## Key Features

- **6-State Finite State Machine (FSM) with Safe Halt Protection**  
  `IDLE → NAVIGATING → VIDEO_PLAYING / QUIZ_SOLVING → RECOVERING → COMPLETED`.  
  Includes slow-network readiness checks (15s iframe/font/image wait), multi-task card completion tracking, passive standby on non-study / SSO pages, and **safe halt without skipping unfinished tasks** when retry limits are reached.
- **Multi-Tab Concurrent Course Execution (Up to 5 Tabs)**  
  Run up to **5 Chaoxing / Unipus course tabs concurrently** (`MAX_CONCURRENT_TABS = 5`). Background tabs are automatically marked `autoDiscardable: false` to prevent browser tab freezing. The Popup / SidePanel includes a **Multi-Course Queue** panel for Start All / Stop All, per-tab Start / Stop isolation, and one-click tab focus switching.
- **Chaoxing Multi-Video Ordering & In-Video Pop-Up Quiz Handling**  
  - When a chapter node contains 2+ videos, slots are collected in deterministic top-to-bottom DOM order with isolated badge/completion tracking and automatic pausing of sibling videos—never skipping the first video or mixing up states.
  - When an in-video pop-up choice quiz (`.ans-videoquiz`) appears, the extension solves it via AI first, falls back to deterministic option retries if needed, and automatically skips the blocked video if the quiz remains unsolvable so automation never stalls.
- **Dual-Channel AI Quiz Solver + 7,027-Glyph Offline Font Decryption + Cache**  
  - Solves standard quizzes via fast text LLMs (DeepSeek / Gemini / Volcengine Ark GLM / custom OpenAI-compatible endpoints).
  - Detects Chaoxing `.font-cxsecret` obfuscated fonts and decrypts them locally in milliseconds using the bundled **FRB2 glyph table (`font_ref_cx.bin`, 7,027 characters)** before sending clean plaintext to the text LLM; automatically falls back to Vision LLM screenshot recognition on rare/low-confidence glyphs, or switches to dry-run pause if no Vision channel is configured.
  - Supports Unipus media-paired exercises (compliant random fill by question type), automatic skipping of discussion/comment pages, modal dismissal, and max playback rate on Unipus.
  - Native support for Volcengine Ark `/api/v3/responses` with reasoning disabled (`thinking: { type: 'disabled' }`), terse JSON retry on content filters, server-side submit verification, and a **500-question local answer cache**.
- **Dual-Modal DOM Distillation & Hot-Patch Selectors**  
  Distills visible viewport elements with `[xczId]` anchors alongside tab screenshots for recovery and persistent CSS selector hot-patching (with one-click reset).

---

## Quick Installation

1. **Download Release Archive (Recommended)**  
   Download `viclance-learning-assistant-v0.1.0.zip` from **Releases** and extract it to a permanent local folder (ensure `manifest.json` is directly inside that folder).  
   Open `edge://extensions/` or `chrome://extensions/` → enable **Developer mode** → click **Load unpacked** and select the extracted folder.
2. **User Guide**  
   See [`USER_GUIDE.md`](./USER_GUIDE.md) (Chinese) for detailed configuration steps, safety switches, upgrade instructions, and log troubleshooting.

---

## Local Development & Build

Built with [Bun](https://bun.sh/), Vite 7, `@crxjs/vite-plugin`, and TailwindCSS v4:

```bash
# Install dependencies
bun install

# Run unit tests
bun test

# TypeScript typecheck
bun run typecheck

# Production build (outputs to dist/)
bun run build

# Build and package distributable zip (outputs to release/viclance-learning-assistant-v0.1.0.zip)
bun run pack
```

---

## Project Structure

```text
├── manifest.config.ts          # MV3 manifest and permissions
├── vite.config.ts              # Vite + CRXJS (including MAIN-world IIFE injection)
├── scripts/
│   ├── gen-icons.ts            # Extension icon generator
│   └── pack.ts                 # Build & zip packaging script
├── src/
│   ├── types/contracts.ts      # Shared types, message protocol & FSM contracts
│   ├── adapters/               # Platform adapters (Chaoxing, In-Video Quiz, Unipus)
│   ├── background/             # Service Worker, multi-tab coordinator & LLM proxy
│   ├── content/                # FSM engine, AI quiz solver, self-healing & RPC bridge
│   ├── inject/                 # MAIN-world anti-blur / anti-visibility detection
│   ├── ui/                     # Popup & SidePanel dashboard
│   └── utils/                  # Offline font decryptor, DOM distiller, URL helpers, cache, logger & storage
├── tests/                      # Bun unit test suite
├── README.md                   # 简体中文文档
└── USER_GUIDE.md               # Detailed user guide (Chinese)
```

---

## Privacy & Disclaimer

- API keys are stored strictly locally in `chrome.storage.local`. Requests go directly from the extension Service Worker to your configured model endpoint with zero third-party relay servers. Exported logs automatically redact secrets, and inactive tabs are blocked from screenshot capture.
- This project is intended solely for research on browser automation, multimodal DOM parsing, and learning assistance. Please comply with your institution's and platform's terms of use.
