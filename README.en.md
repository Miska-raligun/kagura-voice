# Kagura Voice

**She lives in a little device on your desk, remembers what you said — and your data never leaves your home.**

[中文](README.md)

![Admin UI](docs/screenshots/kagura-admin.jpg)

![Demo: send a message on the web, hear the reply on the device](docs/screenshots/kagura-demo.gif)

A Chinese AI companion that runs on your own computer: the server thinks, remembers, and reminds; you chat with her on the web, your phone, Feishu, or QQ. With an M5Stack CoreS3, she can also live in a desktop device that listens, speaks, sees, and reacts to touch — hardware is optional.

- **Install and go**: Windows / Linux installer, one program with everything included (no Python, Node, or MQTT broker to set up)
- **Built-in agent system**: persona files, long-term memory, scheduled tasks, heartbeat check-ins, multi-agent collaboration
- **Your model, your choice**: DeepSeek, Qwen, Kimi, GLM, Claude, GPT, Gemini, local Ollama — bring your own API key
- **Local admin UI**: edit personas, view conversations, manage schedules and IM channels in the browser

## Download

Grab the latest build from [Releases](https://github.com/Miska-raligun/kagura-voice/releases): Windows installer, Debian/Ubuntu `.deb`, Linux AppImage, and optional CoreS3 firmware.

## Privacy

Everything runs on your machine. Conversations, memory, and files stay local; the only network calls are to the model and voice providers you configure yourself.
