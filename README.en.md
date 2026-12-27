# Kagura Voice

**She lives in a little device on your desk, remembers what you said — and your data never leaves your home.**

[中文](README.md)

![Admin UI](docs/screenshots/kagura-admin.jpg)

![Demo: send a message on the web, hear the reply on the device](docs/screenshots/kagura-demo.gif)

A Chinese AI companion that runs on your own computer: the server thinks, remembers, and reminds; you chat with her on the web, your phone, Feishu, or QQ. With an M5Stack CoreS3, she can also live in a desktop device that listens, speaks, sees, and reacts to touch — hardware is optional.

- **Install and go**: Windows / Linux installer, one program with everything included (no Python, Node, or MQTT broker to set up)
- **Built-in agent system**: persona files, long-term memory, scheduled tasks, heartbeat check-ins, multi-agent collaboration
- **Direct external coding agents** (since 1.0.0-rc.61): connect Claude Code, Codex, Gemini CLI and more from a list, point them at a project folder (on Windows, ones installed in WSL work too), and just ask her to "have Codex fix this bug" — commands and file changes ask for your approval first; a task can also fan out to 1–4 agents working in parallel copies, then you merge the best one. Note: per the release notes, a full end-to-end run with a real external agent, and the WSL route, have not yet been fully verified in a real environment
- **Small online updates** (since 1.0.0-rc.64): updates normally download only the changed code (under ~2MB) and restart automatically, rolling back if the new version fails to start
- **Your model, your choice**: DeepSeek, Qwen, Kimi, GLM, Claude, GPT, Gemini, local Ollama — bring your own API key
- **Local admin UI**: edit personas, view conversations, manage schedules and IM channels in the browser
- **1.0.0-rc.67 is a bug-fix release**: no new features, 118 bugs fixed (voice-reminder times, cameras actually stopping after a livestream, tools not running twice, phone/web chat, printer, proxy, memory tidying, and more); it also closes a hole where, with no passcode set, the monitor page could be borrowed to act with your permissions — after upgrading, check the monitor page for scheduled-photo plans you don't recognize (existing plans still count as yours). Devices connecting through a reverse proxy are no longer trusted automatically; see the release notes if you rely on that setup

## Download

Latest: [1.0.0-rc.67](https://github.com/Miska-raligun/kagura-voice/releases/tag/v1.0.0-rc.67) (pre-release). Grab it from [Releases](https://github.com/Miska-raligun/kagura-voice/releases): Windows installer, Debian/Ubuntu `.deb`, Linux AppImage, and optional CoreS3 firmware.

## Privacy

Everything runs on your machine. Conversations, memory, and files stay local; the only network calls are to the model and voice providers you configure yourself.
