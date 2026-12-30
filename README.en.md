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
- **1.0.0-rc.70**: ships two built-in animated looks, Dynamic Kagura and Dynamic Rin (in-house Rig2D, works offline, no image-generation service or extra SDK needed; fresh installs can try Kagura in the default conversation, existing looks are kept, and switching in the character drawer keeps the conversation identity and your draft; a static image is shown when reduced motion is on or WebGL2 is unavailable, and standard Live2D still needs separately licensed components and models); CoreS3 gains two 320×240 animation packs (blinking, listening, thinking, lip-sync, and interactions) — pick an animation-capable CoreS3 and its agent under "Devices" and choose "follow look only", while the original agent still handles the conversation. rc.69 also added desktop integration (global navigation and themes follow the character), experimental Rig2D / animated frames / CoreS3 preview in the character workshop, and scheduled dispatch (external_task supports `when`, and to-dos and scheduled tasks can pick an ACP executor). Testing notes: back up your data first and use the full installer for your platform; older firmware needs "update device code" under Devices → Images & Code, confirmed on the device; per the release notes, device animation has passed simulation tests but real-device behavior is still to be verified, as is standard Live2D playback. If you are upgrading from before rc.67, also check the monitor page for scheduled-photo plans you don't recognize (rc.67 closed a hole where, with no passcode set, the monitor page could be borrowed to act with your permissions; existing plans still count as yours)

## Download

Latest: [1.0.0-rc.70](https://github.com/Miska-raligun/kagura-voice/releases/tag/v1.0.0-rc.70) (pre-release). Grab it from [Releases](https://github.com/Miska-raligun/kagura-voice/releases): Windows installer, macOS zip (Apple Silicon / Intel), Debian/Ubuntu `.deb`, Linux AppImage, and optional CoreS3 firmware. Installers are not signed yet: Windows may warn about an unknown publisher, and the macOS build is only ad-hoc signed and not notarized by Apple, so the system may block the first launch.

## Privacy

Everything runs on your machine. Conversations, memory, and files stay local; the only network calls are to the model and voice providers you configure yourself.
