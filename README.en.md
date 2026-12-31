# Kagura Voice

**She lives in a little device on your desk, remembers what you said — and your data never leaves your home.**

[中文](README.md)

![Admin UI](docs/screenshots/kagura-admin.jpg)

![Demo: send a message on the web, hear the reply on the device](docs/screenshots/kagura-demo.gif)

A Chinese AI companion that runs on your own computer: the server thinks, remembers, and reminds; you chat with her on the web, your phone, Feishu, or QQ. With an M5Stack CoreS3, she can also live in a desktop device that listens, speaks, sees, and reacts to touch — hardware is optional.

- **Install and go**: Windows / macOS / Linux installer, one program with everything included (no Python, Node, or MQTT broker to set up)
- **Built-in agent system**: persona files, long-term memory, scheduled tasks, heartbeat check-ins, multi-agent collaboration
- **Direct external coding agents** (since 1.0.0-rc.61): connect Claude Code, Codex, Gemini CLI and more from a list, point them at a project folder (on Windows, ones installed in WSL work too), and just ask her to "have Codex fix this bug" — commands and file changes ask for your approval first; a task can also fan out to 1–4 agents working in parallel copies, then you merge the best one. Note: per the release notes, a full end-to-end run with a real external agent, and the WSL route, have not yet been fully verified in a real environment
- **Small online updates** (since 1.0.0-rc.64): updates normally download only the changed code (under ~2MB) and restart automatically, rolling back if the new version fails to start
- **Your model, your choice**: DeepSeek, Qwen, Kimi, GLM, Claude, GPT, Gemini, local Ollama — bring your own API key
- **Local admin UI**: edit personas, view conversations, manage schedules and IM channels in the browser
- **1.0.0-rc.73**: adds a thinking-only guard (when a native model keeps thinking without producing text or tool calls, it tries to abort that inference, keeps completed tool results, and retries once with thinking off; to-dos and higher thinking levels wait longer, and it can be turned off in system settings), with session stats showing guard triggers and counting provider usage already returned during recovery; text-only chat when no voice service or playback target is available (skips auto-read-aloud and extra voice summaries, and phones without text-to-speech configured can still receive text replies); first-time setup now verifies the model can return text before saving, with voice, hardware devices, and messaging channels all optional. rc.72 also fixed full-follow binding for the default conversation character, separated character and background for Dynamic Kagura and Dynamic Rin with adjusted motion (desktop WebGL mesh deformation, up to 60 FPS in the foreground depending on device performance), and re-baked both CoreS3 JPEG animation sets; rc.71 added no-flashback-to-old-image behavior, an on-device CoreS3 trial entry, streaming lip-sync, and gaze guidance for the desktop portrait. Testing notes: back up your data first; after upgrading the desktop app, update the device code separately under Devices → Images & Code and confirm on the board — update notices go to all online compatible devices that need them; per the release notes, the device side has passed simulation tests but real-device smoothness is still to be verified. If you are upgrading from before rc.67, also check the monitor page for scheduled-photo plans you don't recognize (rc.67 closed a hole where, with no passcode set, the monitor page could be borrowed to act with your permissions; existing plans still count as yours)

## Download

Latest: [1.0.0-rc.73](https://github.com/Miska-raligun/kagura-voice/releases/tag/v1.0.0-rc.73) (pre-release). Grab it from [Releases](https://github.com/Miska-raligun/kagura-voice/releases): Windows installer, macOS zip (Apple Silicon / Intel), Debian/Ubuntu `.deb`, Linux AppImage, and optional CoreS3 firmware. Installers are not signed yet: Windows may warn about an unknown publisher, and the macOS build is only ad-hoc signed and not notarized by Apple, so the system may block the first launch.

## Privacy

Everything runs on your machine. Conversations, memory, and files stay local; the only network calls are to the model and voice providers you configure yourself.
