<div align="center">

<img src="desktop/icon/icon-1024.png" width="112" alt="CPM-o Desktop" />

<h1>CPM-o Desktop</h1>

<a href="https://openbmb.cn/en/application/cpm-o-desktop">Official website</a>

<p><b>A desktop agent harness for MiniCPM-o 5.5, a full-duplex, omni-modal model.</b></p>

[![Download installer](https://img.shields.io/badge/Download%20installer-2ea44f?style=flat-square&logo=github&logoColor=white)](https://github.com/OpenBMB/CPM-o-Desktop/releases)

[News](#news) · [Introduction](#introduction) · [Capabilities](#capabilities) · [Demo & Metric](#demo--metric) · [Quick start](#quick-start) · [FAQ](#faq) · [Community](#community) · [Citation](#citation) · [License](#license)

English · [简体中文](README.zh-CN.md)

</div>

## News

- **2026-12-30** · 💻 [Run MiniCPM-o 5.5 Q4_K_M locally](docs/local-o55.md) with one click on Apple Silicon Macs (32 GB of unified memory recommended).
- **2026-12-30** · 🎙️ [LivePilot](docs/livepilot-cua.md) brings Skydive-style full-duplex computer use (CUA) to macOS.
- **2026-12-29** · 🤗 MiniCPM-o 5.5 weights are now open source on [Hugging Face](https://huggingface.co/openbmb/MiniCPM-o-5_5) and [ModelScope](https://modelscope.cn/models/OpenBMB/MiniCPM-o-5_5).

## Introduction

**CPM-o Desktop** is an open-source agent harness for MiniCPM-o 5.5. It includes a local runtime and a desktop client. Agents can process audio, video, text and events together. They keep listening and responding to interruptions and follow-up questions even as they carry out multi-step tasks, call tools or coordinate with sub-agents.

Developers can connect their own model endpoints, add tools through plugins and MCP, and use the built-in task manager, memory retrieval and permission controls. The desktop client shows conversations, task progress and tool calls so you can trace and debug a request from the first user input to the final reply.

### Architecture

An asynchronous message bus separates real-time conversation from task execution. While the background model reasons through a task or waits for a tool, the foreground keeps listening and speaking, so you can interrupt or give new instructions.

<img src="docs/figures/cpmo-harness-main.svg" width="100%" alt="MiniCPM-o 5.5 keeps listening and speaking while the task model runs tools and agents. An asynchronous bus carries requests, progress and results between them." />

- **Foreground.** MiniCPM-o 5.5 continuously processes audio, video, text and events. It listens while speaking, handles interruptions and calls lightweight tools directly.
- **Background.** A separate language model breaks complex tasks into steps, coordinates tools and delegates work to local [sub-agents](docs/sub-agents.md).
- **Message bus.** The foreground sends a request through `delegate_task` and keeps listening. Follow-ups and cancellations go to the active task. Progress, questions and a short spoken summary come back over the same bus.

See the [architecture guide](docs/architecture.md) for the audio pipeline, task routing and plugin interfaces.

## Capabilities

| Capability | What you can do |
| --- | --- |
| Full-duplex conversation | Share your camera or screen, talk over the assistant, or switch to text in the same session. Use [local speech recognition](docs/asr.md) for transcripts. |
| Full-duplex computer use (CUA) | [LivePilot](docs/livepilot-cua.md) keeps listening while it operates your Mac. Say “Open Downloads,” then add “Show the two newest PDFs side by side.” You can change the task, pause or stop it by voice. |
| Task management | Add instructions to a running task, start an unrelated task in parallel, inspect tool calls or stop a task. Answer questions by voice or on screen. |
| Tools and plugins | Add a Cordis plugin, connect an MCP server or register a tool at runtime under `tools/dynamic/`. Review new tools before enabling them. |
| Local agents | Connect Codex, Claude Code and other CLI agents over ACP. Run in a registered workspace or isolate changes in a Git worktree. |
| Memory and retrieval | Keep a compact [memory profile](docs/foreground-memory.md) in the conversation. Search past notes and outputs with keyword and vector search in SQLite. |
| Permissions and diagnostics | Approve a tool once or for the session, or deny it. Trace a request from delegation to the spoken reply using bus events, tool logs and timing data. |

<details>
<summary><b>Desktop tour</b> · Conversation, tasks, tools, memory and more</summary>

<img src="docs/assets/readme/chat-overview-en.png" width="100%" alt="Conversation with a task list, approval request and question alongside the transcript" />

<table>
  <tr>
    <td width="50%" valign="top"><b>Tasks</b><br/>
      <img src="docs/assets/readme/tasks-en.png" width="100%" alt="Tasks page: background tasks grouped by session with step counts, elapsed time and failure reasons" />
    </td>
    <td width="50%" valign="top"><b>Tools and plugins</b><br/>
      <img src="docs/assets/readme/capabilities-en.png" width="100%" alt="Capabilities page: foreground tools, background tools, MCP servers and sub-agents with per-tool switches" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>Artifacts</b><br/>
      <img src="docs/assets/readme/outputs-en.png" width="100%" alt="Artifacts page: notes, files and command output archived by day" />
    </td>
    <td width="50%" valign="top"><b>Memory</b><br/>
      <img src="docs/assets/readme/memory-en.png" width="100%" alt="Memory page: compact L1 profile, L2 summary layer and compression state" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>Canvases</b><br/>
      <img src="docs/assets/readme/canvas-en.png" width="100%" alt="Canvas template library with sine wave, choice card, line, pie and bar chart templates" />
    </td>
    <td width="50%" valign="top"><b>Camera and screen sharing</b><br/>
      <img src="docs/assets/readme/chat-video-screen-share-en.png" width="100%" alt="Conversation page with a floating video window showing a shared screen fed to the model at 1 fps" />
    </td>
  </tr>
</table>

Screenshots use sample data and have been translated from Chinese. You can also enable the [browser reading companion](docs/reading-companion.md) or the [desktop companion](docs/desktop-pet.md).

</details>

<details>
<summary><b>Voice model support</b> · MiniCPM-o 5.5, GPT-Live, MOSS Live, Gemini Live and Qwen-Omni Realtime</summary>

The foreground adapter translates each provider's protocol into the same internal events. Switch voice models for the next session without changing the task model.

<img src="docs/assets/readme/duplex-models-en.png" width="100%" alt="MOSS Live voice endpoint editor with the provider dropdown open: MiniCPM-o, OpenAI GPT-Live, MOSS Live, Gemini Live and Qwen-Omni Realtime" />

| Provider | Protocol | Tools and delegation | Video |
| --- | --- | --- | --- |
| MiniCPM-o | `semantic-v5` | Foreground tools and delegation | Yes |
| OpenAI GPT-Live | `gpt-live` | Delegation only | No |
| MOSS Live | `moss-live` | Foreground tools and delegation | Yes |
| Gemini Live | `gemini-live` | Foreground tools and delegation | No |
| Qwen-Omni Realtime | `qwen-omni-realtime` | Foreground tools and delegation | No |

</details>

<details>
<summary><b>Long-running multimodal memory</b> · Original media archive, background summaries, hybrid search and session handoff</summary>

An optional local archive keeps the original audio, video, messages and events; committed turns are compressed in the background into a compact L1 profile and searchable L2 summaries, with keyword and vector search on top. When a long session nears the voice model's context limit, the conversation is condensed and a fresh connection warms up with that memory at a natural pause, so the session continues without a fixed turn limit.

<img src="docs/assets/readme/long-memory-en.png" width="100%" alt="Memory page: long-term memory events, L2 distilled summaries with index health, and foreground session compression status across two sessions" />

See [Long-running foreground memory](docs/foreground-memory.md) for the archive, compression and handoff details.

</details>

<details>
<summary><b>Browser reading companion</b> · Read, highlight and walk through your own Chrome pages while you talk</summary>

Turn it on in **Settings → Browser reading companion**, export the Chrome extension and load it once. While you talk, MiniCPM-o 5.5 can read the page you are on, highlight passages as it explains them and walk through it step by step; in the background it can also read long articles, translate pages and act on the page with your approval.

<img src="docs/assets/readme/reading-companion-en.png" width="100%" alt="Settings › Browser reading companion: enabled, waiting for the extension on 127.0.0.1:18931, Export extension button and three-step Chrome install guide" />

See [Browser reading companion](docs/reading-companion.md) for setup, permissions and diagnostics.

</details>

<details>
<summary><b>Command mode</b> · Talk to LivePilot while it operates your Mac</summary>

Choose **Settings → Desktop pet → Pet mode → Command control**, then select **LivePilot**. MiniCPM-o 5.5 keeps listening as a separate agent reads the active window, clicks, types and checks the result. You can add the next step or correct an earlier instruction without waiting for a reply. Take over the mouse or keyboard to pause, or press Esc to stop.

The default speech recognition mode and MiniCPM-o 5.5’s direct Freefall mode are also available. See the [LivePilot guide](docs/livepilot-cua.md) for setup and examples.

<img src="docs/assets/readme/command-mode-en.png" width="100%" alt="Settings › Desktop pet: Pet mode dropdown expanded with Voice conversation and Command control (no voice reply), with the mode explanation at right" />

Requires the macOS desktop app and Accessibility permission. LivePilot can use accessible controls without screenshots. To include screenshots, grant Screen Recording permission on macOS 14 or later. See [Desktop pet](docs/desktop-pet.md) and [CUA settings](docs/config-reference.md#cua).

</details>

## Demo & Metric

### App in action

<table>
  <tr>
    <td width="50%" valign="top">



<p><b>Everyday use</b> — talking to MiniCPM-o 5.5 in the desktop app: listening, interrupting and delegating tasks hands-free.</p>
</td>
<td width="50%" valign="top">



<p><b>Coding by voice</b> — “Replace the mountains with a beach and add some palm trees.” MiniCPM-o 5.5 acknowledges the request and passes the edit to a local coding agent while you keep talking. The <a href="docs/coding-front-door.md">coding interface</a> shows the transcript, diff and terminal output.</p>
</td>
  </tr>
</table>

### From desktop to hardware

The hardware versions below evolved from CPM-o Desktop to showcase the capabilities of MiniCPM-o 5.5.

<table>
  <tr>
    <td width="50%" valign="top">



<p><b>Gesture-controlled robot vacuum</b> — continuous gesture recognition in video mode; the robot vacuum follows the configured hand gestures.</p>
</td>
<td width="50%" valign="top">



<p><b>Unitree robot in full duplex</b> — talking with MiniCPM-o 5.5 in full duplex while the robot walks forward and backward.</p>
</td>
  </tr>
</table>

## Quick start

On Apple Silicon, [set up MiniCPM-o 5.5 Q4_K_M locally](docs/local-o55.md) from Settings → Models and endpoints. The download is about 23 GiB; allow 50 GiB for conversion. For macOS desktop control, see [LivePilot](docs/livepilot-cua.md).

Download a desktop build from [Releases](https://github.com/OpenBMB/CPM-o-Desktop/releases) or run the web interface from source. See [platform support](docs/multiplatform.md) for macOS and Linux requirements and experimental Windows support.

### Run from source

Use Node.js 22.23.3 and pnpm 11.7.0 to match the release build. Run the initial build before starting the development server so it can load the core package from `dist/`.

```sh
git clone https://github.com/OpenBMB/CPM-o-Desktop.git
cd CPM-o-Desktop
pnpm install
pnpm -r build
pnpm dev
```

Open <http://localhost:46173>. The [coding interface](docs/coding-front-door.md) runs at <http://localhost:46180>. To build the native app, follow the [desktop build guide](desktop/README.md).

### Start a voice session

You can access the MiniCPM-o 5.5 Realtime API through the ModelBest Open Platform. [View MiniCPM-o 5.5 model details](https://platform.modelbest.cn/console/models/MiniCPM-o-5.5).

In **Settings → Models & endpoints**, configure the two models using your own endpoints:

1. **Voice model:** Select MiniCPM-o, enter your deployment's WebSocket URL and choose the matching protocol. Use **Test connection**, then **Save & use**.
2. **Task model:** Enter an OpenAI-compatible API base URL, model name and API key. Choose **Save & use**.
3. Return to the start page, click the microphone and allow microphone access. Try interrupting a reply, then ask for a follow-up while a task runs.

SQLite is created on first launch. Data and settings live in `~/.cpm-harness` on macOS and Linux or `%USERPROFILE%\.cpm-harness` on Windows. Audio goes to your selected voice endpoint. See the [configuration reference](docs/config-reference.md) for file-based settings and optional services.

### Languages

The interface comes with six built-in languages: Simplified Chinese, English, French, Russian, Japanese and Korean. Language packs shipped in `apps/admin-web/public/locales/` (built into the app) also appear in the language menu and are selected automatically when they match your system language — for example, when `pt-BR.json` is bundled, it is used on a `pt-BR` / `pt-*` system without any setup. We do not release every requested language as a built-in; you can supply your own translation file instead.

To add a language such as `pt-BR`:

```sh
pnpm i18n:template en --out pt-BR.json
mkdir -p ~/.cpm-harness/locales
mv pt-BR.json ~/.cpm-harness/locales/pt-BR.json
```

Edit `native`, `english` and the translated strings first (parameterized messages use `{0}`, `{1}`… placeholders). Refresh the page: the language appears in the language menu, is selected automatically when your system language matches (`pt-BR` or another `pt-*` tag), and missing entries fall back to English. A file with the same code in `~/.cpm-harness/locales/` overrides the bundled one; on Windows the user directory is `%USERPROFILE%\.cpm-harness\locales`. See [Languages and translations](docs/languages.md) for the file format, template generator and limitations.

### FAQ

<details>
<summary><b>The connection test fails, or the first connection drops immediately.</b></summary>

<br/>

Check the endpoint URL and protocol first. If the gateway is reachable, the model worker may still be starting up or may be offline. Check the deployment and retry once the worker is ready. If the first connection closes with code `1011`, try reconnecting once.

</details>

<details>
<summary><b>I'm talking and nothing happens.</b></summary>

<br/>

Check the microphone permission first, in the browser and in the OS. Then look at `uplink_rms`
under Settings › Diagnostics › Monitoring: all zeros means audio is not reaching the pipeline. Also
make sure you are not muted.

</details>

<details>
<summary><b>I refreshed the page and the session was gone.</b></summary>

<br/>

That is expected: a duplex session lives and dies with its connection. Start a new one from the
start page — the history is still in the sidebar and can be replayed.

</details>

<details>
<summary><b>Does my audio leave the machine?</b></summary>

<br/>

Audio goes to the voice model endpoint you configure. If that endpoint is remote, your audio leaves the machine. Speech recognition, wake word detection, voiceprint checks and database storage are local by default. If you enable hosted transcription, audio also goes to that provider.

</details>

## Citation

If you use CPM-o Desktop in your research, please cite the software using this BibTeX entry.

```bibtex
@misc{cpmo_desktop,
  author = {{ModelBest Inc}},
  title  = {{CPM-o Desktop: An Open-Source Full-Duplex Omni Agent Harness for MiniCPM-o 5.5}},
  year   = {2026},
  url    = {https://github.com/OpenBMB/CPM-o-Desktop}
}
```

## License

CPM-o Desktop is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [THIRD-PARTY.md](THIRD-PARTY.md) for third-party licenses, asset sources and components distributed separately.

## 💬 Community

- For technical issues and feature requests, please open a [GitHub Issues](https://github.com/OpenBMB/CPM-o-Desktop/issues/new/choose). Include your platform, app version and steps to reproduce a bug.
- [Read the contribution guide](CONTRIBUTING.md) for development and test commands, and meet the [contributors](CONTRIBUTORS.md).
- Report security issues privately using [SECURITY.md](SECURITY.md).
- Join our community channels:

<table width="100%">
<tr>
<td width="50%" align="center"><b>Feishu Community</b></td>
<td width="50%" align="center"><b>Discord Community</b></td>
</tr>
<tr>
<td align="center"><img src="docs/assets/readme/qr/qr-feishu.png" width="200" alt="Feishu QR code"/></td>
<td align="center"><img src="docs/assets/readme/qr/qr-discord.png" width="200" alt="Discord QR code"/></td>
</tr>
</table>

## Star History

<a href="https://star-history.com/#OpenBMB/CPM-o-Desktop&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OpenBMB/CPM-o-Desktop&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=OpenBMB/CPM-o-Desktop&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=OpenBMB/CPM-o-Desktop&type=Date" />
  </picture>
</a>
