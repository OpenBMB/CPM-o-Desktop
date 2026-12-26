# CPM-o Desktop user guide

> For people who install the desktop app from Releases and use it day to day. To build it yourself, work on the
> code or contribute, start with the [README](../README.md) and [CONTRIBUTING](../CONTRIBUTING.md).
>
> 中文版：[user-guide.zh-CN.md](user-guide.zh-CN.md).
>
> This guide uses the labels of the English interface. The interface ships in English / 简体中文 / Français /
> Português (Brasil) / Русский / 日本語 / 한국어, follows your system language and switches without a reload (the
> coding front door is English and Chinese for now). Wording of individual buttons may differ slightly between
> minor versions — the app is the final word.

**Fastest path**: install → connect the two models → go back to the start page and click **Start talking**.
Chapters 1–4 cover that path; the rest is page-by-page detail and troubleshooting.

- [1. What it is](#1-what-it-is)
- [2. Download and install](#2-download-and-install)
- [3. First launch and system permissions](#3-first-launch-and-system-permissions)
- [4. First-run guide: connect two models](#4-first-run-guide-connect-two-models)
- [5. The start page](#5-the-start-page)
- [6. The conversation page](#6-the-conversation-page)
- [7. Settings › Models & endpoints](#7-settings--models--endpoints)
- [8. The other pages](#8-the-other-pages)
- [9. Coding front door](#9-coding-front-door)
- [10. FAQ](#10-faq)
- [11. Platforms and known differences](#11-platforms-and-known-differences)
- [12. Feedback, contributing, licence](#12-feedback-contributing-licence)

---

## 1. What it is

CPM-o Desktop is a desktop assistant you talk to. Two models share the work:

- **The foreground voice model** listens and speaks at the same time. You can cut in whenever you like, it
  answers in milliseconds, and it **never blocks**.
- **The background task model** does the work. Lookups, multi-step operations, tool calls and driving local
  coding agents all go to it; when it is done it hands one sentence back to the foreground.

The two never call each other's functions — they exchange messages on an internal bus. A typical round:

1. You ask the foreground for something that needs doing, e.g. "look up tomorrow's weather in Beijing and put
   it in a table".
2. The foreground **hands it to the background**. A "background working" entry appears in the conversation and
   you can keep talking about something else.
3. When the background finishes, the foreground says the result out loud; the task card in the right rail shows
   "Returned to voice model · spoken".

Three things worth knowing up front:

- **One voice session at a time.** That holds across the main window and the desktop pet.
- **You make the calls.** Before anything risky (sending out, rewriting files, commands outside the allowlist)
  the background shows a card and asks. How much it asks is set by the permission tier
  (see [5.2](#52-permission-tiers)).
- **Your data stays on this machine.** Conversations, recordings and memory live in the local data directory,
  and every model capability comes from endpoints and keys you supply. **There is no account to create.**

> For the design behind this (how the two models divide work, the plugin container, the wire-dialect layer, the
> delegation protocol) see [architecture.md](architecture.md).

## 2. Download and install

### 2.1 Where to get it

Download from the [Releases](../../../releases) page. Each release provides:

| File | Platform |
| --- | --- |
| `cpm-o-desktop-<version>-darwin-arm64.dmg` | macOS, Apple silicon |
| `cpm-o-desktop-<version>-darwin-amd64.dmg` | macOS, Intel |
| `cpm-o-desktop-<version>-linux-amd64.deb` | Linux x86_64, Debian / Ubuntu package |
| `cpm-o-desktop-<version>-linux-amd64.tar.gz` | Linux x86_64, portable archive |
| `cpm-o-desktop-<version>-windows-amd64-setup.exe` | Windows x86_64 installer (experimental) |
| `*.sha256`, `SHA256SUMS` | Checksums for the packages above |

Not sure which Mac you have: Apple menu › About This Mac, and look at the Chip line (Apple M… is arm64,
Intel Core is amd64).

Verify the download before installing:

```sh
sha256sum -c SHA256SUMS --ignore-missing    # on macOS use shasum -a 256 -c
```

### 2.2 macOS

1. Open the `.dmg` and drag **CPM-o Desktop** into Applications.
2. Launch it from Applications or Launchpad.

> **Drag it into Applications before opening it.** Running it straight from the installer volume means updates
> can never be installed in place (the app says so: "The app is running from the installer volume; drag CPM-o
> Desktop into Applications first").

- Requires **macOS 13 or later**.
- Official packages are Developer ID signed, notarized by Apple and have the ticket stapled. If macOS says the
  app "was downloaded from the Internet" the first time, click Open.
- If you built it yourself without signing (`--adhoc`), right-click › Open the first time, or allow it under
  System Settings › Privacy & Security. See [10.1](#101-cant-open-the-app-on-macos-or-macos-says-it-cannot-verify-the-developer).

### 2.3 Linux

Linux packages are **unsigned**; check them against the release checksums. Requires x86_64, WebKitGTK 4.1 and
glibc ≥ 2.34 (Ubuntu 22.04+ / Debian 12+).

**`.deb`:**

```sh
sudo apt install ./cpm-o-desktop-<version>-linux-amd64.deb
```

Use `apt`, not `dpkg`: it pulls in dependencies and recommended packages, including the CJK font a Chinese
interface needs. Launch "CPM-o Desktop" from the application menu, or run `cpmo-desktop` in a terminal. The app
is installed under `/opt/cpmo-desktop`.

**Portable archive:**

```sh
tar -xzf cpm-o-desktop-<version>-linux-amd64.tar.gz
./cpmo-desktop/cpm-harness
```

The program finds its bundled Node and interface assets relative to itself — **do not copy the binary out on
its own**.

Known limits: Wayland and proprietary GPU drivers are not covered; in-app screen sharing is unavailable on
Linux (use "Open in browser" when you need it, see [3.4](#34-screen-sharing-requirements)); without a
compositor the desktop-pet window is not created and the log says why.

### 2.4 Windows

A per-user NSIS installer, **unsigned and still experimental**: it is built every release but not published
every time, and it has not been fully verified on real hardware.

1. Run `cpm-o-desktop-<version>-windows-amd64-setup.exe`. SmartScreen will block it once: More info › Run
   anyway.
2. Launch "CPM-o Desktop" from the Start menu.

WebView2 is required: Windows 11 ships it; on Windows 10 the installer points you at Microsoft's download page.
If something goes wrong, please open an issue with the [log](#106-where-the-logs-are) and the steps to
reproduce.

### 2.5 Where the data lives

All data, configuration and logs live in one directory, and uninstalling does not delete it:

| Platform | Data directory |
| --- | --- |
| macOS / Linux | `~/.cpm-harness` |
| Windows | `%USERPROFILE%\.cpm-harness` |

Inside: `data/` (SQLite database: conversations, recordings, memory, artifacts), `logs/desktop.log` (app log),
`config.json` (optional hand-written config), `models/` (on-device speech models and the like). Settings › Data
& privacy › Data locations can reveal each of them in your file manager, and can export the current config with
secrets redacted.

## 3. First launch and system permissions

### 3.1 First launch

- You see the splash screen, "Starting CPM-o Desktop…". The first launch initializes local data and takes a
  little longer.
- If no model is connected yet, the [setup guide](#4-first-run-guide-connect-two-models) opens by itself.
- The window runs the local interface service (a port on `127.0.0.1`). Menu › View › Open in browser (under
  File on Linux and Windows) opens the same interface in your system browser, sharing data and settings
  completely — screen sharing and location, which the desktop window cannot always offer, work there.

### 3.2 System permissions

The first time you use each of these, the system asks. Allow it.

| Permission | When it is asked | What it is for | If you deny it |
| --- | --- | --- | --- |
| Microphone | The first time you click Start talking | Voice conversation, wake word | The assistant cannot hear you |
| Camera | The first time you open the camera view | Showing the camera to the model | No camera picture |
| Screen recording | The first time you share a screen (macOS) | Showing the screen or window you pick to the model | No screen sharing |
| Location (optional, macOS) | When you use "nearby" style questions | Nearby search and routes from where you are | Those questions get no location |

On Windows, microphone and camera access are under Settings › Privacy & security. On Linux the desktop
environment or sandbox (Flatpak / Snap) manages them, and the browser adds its own prompt when you open the
interface there.

### 3.3 Re-enabling a permission you denied

**macOS**: open System Settings › Privacy & Security, find the matching item (Microphone / Camera / Screen
Recording / Location Services), switch CPM-o Desktop on, then **quit the app with ⌘Q and open it again**.
Closing the window is not enough.

**Windows**: Settings › Privacy & security › Microphone / Camera, allow desktop apps, then restart the app.

Afterwards, open the Audio devices panel and check that the level meter moves when you speak.

### 3.4 Screen sharing requirements

- **macOS 15 and later** supports in-app screen sharing. On older systems the app points you to Settings ›
  About & updates › Open in browser and you share from there.
- **The Linux desktop app does not support** in-app screen sharing; use the browser the same way.
- **Windows** depends on the system's screen-capture permission; if it is denied, the app says so and points
  you at the browser.
- Prefer sharing **a specific window**: sharing the whole screen also captures this app.

## 4. First-run guide: connect two models

Until both models are connected, the first launch opens the setup guide. The steps are down the left, the
language switch is top-right, and "Later" exits — you can rerun it any time from Settings › About & updates ›
Rerun the setup guide (existing configuration is kept).

Steps: **Welcome → Voice model → Task model → Speech-to-text → Embedding memory search → Preferences →
Appearance & palette → Done**. The first two are required; the rest can be skipped.

### 4.1 The voice model (required)

This is what listens to you and answers out loud. Without it you cannot start a session.

The first field is the provider:

| Provider | How you connect | Tools and delegation | Video |
| --- | --- | --- | --- |
| **OpenAI GPT-Live** | the official endpoint or a compatible gateway (`wss://<host>/v1/live/sessions`), Bearer auth | delegation only: its own client-delegation event is mapped onto the same hand-off; foreground tools do not apply | no |
| **MOSS Live** | ruiyu `wss://ruiyumaas.com/v1/realtime`, Bearer auth | foreground tools + `delegate_task` (the frontend model calls tools and results are backfilled) | yes |
| **Gemini Live** | the official endpoint `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`, x-goog-api-key auth | foreground tools + `delegate_task` (the frontend model calls tools and results are backfilled) | no |
| **Qwen-Omni Realtime** | DashScope `wss://dashscope.aliyuncs.com/api-ws/v1/realtime`, Bearer auth | foreground tools + `delegate_task` (the frontend model calls tools and results are backfilled) | no |

Then these fields:

| Field | What it means |
| --- | --- |
| Name | Only used in the list; anything you like |
| WS URL | Starts with `ws://` or `wss://`. MiniCPM-o has no public endpoint — enter your own deployment's address |
| Token | Fill in if the backend authenticates. Stored in the local database in clear text, redacted when you export settings |
| Dialect | Must match the deployment; a mismatch is usually rejected immediately after connecting |
| Skip TLS verification | Choose "Skip (self-signed)" when the other side uses a self-signed certificate |

**Choosing the dialect:**

| Dialect | Used for | Notes |
| --- | --- | --- |
| `semantic-v5` | MiniCPM-o 5.5 realtime deployments (audio / omni) | not needed — the built-in voice is chosen with `ref_audio_lang` (`zh` / `en`) |
| `gpt-live` / `moss-live` / `gemini-live` / `qwen-omni-realtime` | fixed when you pick those providers | not needed |

Two conveniences:

- **Test connection** performs a real handshake with the values on the page (GPT-Live only shakes hands and
  never opens a session). Save once it passes.

> How to build or obtain a MiniCPM-o realtime endpoint is not covered by this repository (to be added). This
> guide covers the client side only.

### 4.2 The task model (required)

The background reasons, calls tools and reaches conclusions with it. Any OpenAI-compatible
`/chat/completions` endpoint works.

| Provider preset | Prefilled endpoint |
| --- | --- |
| OpenAI-compatible (custom) | empty; fill it yourself |
| Anthropic | `https://api.anthropic.com` |
| OpenAI | `https://api.openai.com/v1` |
| Alibaba Cloud DashScope | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| DeepSeek | `https://api.deepseek.com/v1` |
| Zhipu GLM | `https://open.bigmodel.cn/api/paas/v4` |
| Moonshot Kimi | `https://api.moonshot.cn/v1` |
| Ollama (local) | `http://localhost:11434/v1` |

Picking a preset only prefills the endpoint and one common model name (both editable); it **writes no config
and touches no API key**. You supply endpoint, model name and API key:

- A model name starting with `claude` automatically uses the Anthropic Messages API; you do not pick a
  protocol.
- Local endpoints without auth (such as Ollama) still require a non-empty key in this version — any value will
  do.
- Click Test connection, then Save & use.

### 4.3 Speech-to-text (recommended, on by default)

Turns what you say into text so conversations can be searched and replayed. It runs on this machine by default
and audio never leaves it; the first use downloads about 228 MB of models in the background (about 78 MB on
machines with 8 GB of RAM or less). A hosted provider is available in settings.

**Languages**: the on-device models transcribe Chinese, English, Cantonese, Japanese and Korean only (Chinese
and English with the small Paraformer model). Speech in Portuguese, French, Russian and other languages is
force-decoded as Chinese; to speak those, switch transcription to an external service in settings
(Transcription: remote, OpenAI-compatible or custom HTTP) and set the language code, for example `pt`. Spoken
replies in other languages are limited by the voice model itself (its reference audio covers Chinese and
English). The assistant replies in the language you speak, falling back to the session's Language option when
yours is unclear. Details: [asr.md](./asr.md).

### 4.4 Embedding memory search (optional)

Lets long-term memory be recalled by meaning. Computed locally by default, text never leaves the machine; the
model is about 129 MB and is **not downloaded automatically** — click Download on the model card. Skip it and
memory search falls back to keyword full-text matching.

### 4.5 Preferences and appearance (optional)

- **Wake word**: "小助手" (little assistant) by default. It works with the desktop pet's "Wake on name" switch
  (Settings › Desktop pet, off by default): say the word and a session starts. Matching happens on this machine
  and nothing is recorded.
- **Permission tier**: how much the background asks before acting; Standard by default. See
  [5.2](#52-permission-tiers).
- **Appearance**: Liquid Glass or Standard, nine palettes, applied as you click. Standard reduces GPU and
  battery use.

### 4.6 Done

The last page lists what is ready and what is not; every row takes you to the setting that fixes it. Click
Start using to reach the start page. The same checklist stays at the top of Settings › Models & endpoints; the
status dot at the bottom of the sidebar opens Readiness, which re-checks every 30 seconds.

## 5. The start page

The start page is what you see whenever no session is running.

From top to bottom:

- **Greeting and "Last time"**: click "See what it remembers" to look at what the assistant has kept. If the
  background finished tasks after your last session, a line tells you; click "Go and see".
- **Start talking**: one click starts a voice session ("Connecting…" while it connects). To its right is
  **Audio devices**; in the desktop app there is also a round **Desktop pet** button that toggles the pet.
- **This session summary**: one line such as "This session: text + voice · tool calls · shared memory ·
  Standard tier", with **Session options** at the end to expand the details.
- **A notice line**: only when something is not ready, e.g. "Can't start yet: voice model is not ready", with
  Go to settings at the end pointing at the fix.
- **Background still running**: only while background tasks are in flight.

### 5.1 Session options

Click Session options at the end of the summary line; Collapse options hides it again. The choices are
remembered for the next session.

**Channels** (the first row; click to toggle — voice is the basis of the session and is not a switch):

| Channel | Default | Meaning |
| --- | --- | --- |
| Text | on | you can type in the session. Whether typing actually works depends on the voice model's text input, and the input box says so |
| Video | off | show the camera or screen to the model. Turning it on reveals Video source below. Not selectable when the foreground is GPT-Live; the button explains why |
| Tool calls | on | whether the foreground may call tools, including handing work to the background. Off means plain chat and no hand-off |

Turning on text, voice and video all at once is not fully supported yet; the video button shows a note when you
select it together with text.

**The rest:**

| Option | Meaning |
| --- | --- |
| Memory space | Shared memory (default): every session shares one memory. A separate space ("Separate space · name"): its own memory, isolated from the shared one — good for tests or separate topics; type a name at the bottom of the list and click Use it |
| Permission (marked Global) | Whether the background asks before acting. **This changes the global setting**, the same one as Settings › Permissions & security, for all sessions and background tasks |
| Language | Which language this session's system prompts use. Follows the interface language by default; Chinese, English or a custom language are available. The assistant replies in the language you speak; this is only the fallback when yours is unclear |
| Voice (marked Global) | The voice the model speaks with: follow the model's own setting, a preset, or one of your own. Only selectable on models that support custom voices; otherwise the row is greyed out with a reason on hover |
| Video source | Camera, screen sharing, or screen + camera (screen on the left, camera in a narrow column on the right, composed into one frame). Only when video is on |
| Start muted | Join with the microphone muted; unmute when you are ready |
| Share full text with background tasks (on by default) | Long typed input is truncated for the foreground; with this on, the full text goes to the background task |

### 5.2 Permission tiers

| Tier | Before the background acts |
| --- | --- |
| Cautious | ask every step: every tool call, command and message |
| Standard (default) | ask only about outside effects: sending out, rewriting files, commands outside the allowlist |
| Hands-off | never ask; everything runs automatically, and every step can be reviewed afterwards in the trace |

All three entry points edit the same setting: Session options on the start page, the Preferences step of the
setup guide, and Settings › Permissions & security. The cards themselves and spoken approvals are described in
[6.7](#67-approval-cards-and-questions).

### 5.3 Audio devices

Click **Audio devices**:

- **Input (microphone)**: follows the system by default, or pick a specific microphone. The level bar should
  move when you speak.
- **Output (speaker / headphones)**: selectable where the platform allows it; otherwise it shows "Output
  follows the system". The panel has an Open sound settings shortcut on macOS and Windows; Linux has no unified
  entry, so change it in the system settings.
- **Loudspeaker echo cancellation**: when you use speakers, software removes the assistant's own voice from the
  microphone while keeping interrupt-anytime working. Auto (default) turns it on when speakers are detected;
  headphones are unaffected.
- An orange dot and "May echo" mean you are on speakers with a laptop microphone, which can make the voice
  model stop answering. Use headphones, or set echo cancellation to Always on.

Switching microphones mid-session does not interrupt the session; if a device disappears the app falls back to
the system default and says so.

## 6. The conversation page

Click Start talking to get here.

![The conversation page: activity stream in the middle, background tasks on the right, voice bar along the bottom](./assets/readme/chat-overview-en.png)

### 6.1 Layout

- **Top**: the session title, plus chips for this session's memory space and permission tier. The "⋯" menu
  holds View session details, Export session and Copy Trace ID; the header also has New session and a
  right-rail toggle.
- **Middle: the activity stream.** What you and the assistant say, and what the background is doing, appear in
  time order.
- **Right rail**: two tabs, Background tasks and Canvases. Drag to widen, or collapse it.
- **Bottom: the voice bar.**
- **Video window**: appears when video is on; drag it anywhere.

### 6.2 Connection status

The page states the connection honestly:

- **"Queued (2nd of 5, about 1 minute)"**: if your voice gateway supports queueing, this appears while other
  sessions are ahead of you. You are connected automatically when your turn comes — no need to restart; Cancel
  queue stops waiting.
- **"Preparing the model…"**: the voice model is setting up this session, usually ten to twenty seconds; you can
  talk once it connects.
- **"Can't connect to the voice model"**: the real reason follows, with Retry and Details. See
  [10.4](#104-cant-connect-to-the-voice-model).

### 6.3 Activity stream

- Your words and the assistant's are listed in order. While it speaks you see provisional text; when a passage
  ends it is replaced by a more accurate final version.
- If you interrupt the assistant, that passage is marked "interrupted".
- The ▶ that appears on hover replays the recording (it steps aside while the model is speaking live).
- **Background task progress**: once work is handed over, a group appears with its state (queued, working,
  done, failed, stopped), step count and elapsed time. Expand process shows each step, View result the full
  output, View trace the detailed execution record.
- When you add a requirement or cancel a task, a small marker shows what happened to your words ("added to
  task …", "cancelled task …").
- Thinking blocks are collapsed by default; open one to read the model's reasoning.

### 6.4 Right rail: background tasks and canvases

**Background tasks** — one card per task:

- The box "Add a line for the background, e.g. 'also send a copy in English'" adds a requirement to that task.
- **Stop** interrupts it; after confirming, the assistant says "Background task cancelled."
- **View trace** shows the detailed steps.
- When it finishes, the card reads "Returned to voice model · spoken", meaning you have heard the result. A
  task that finishes after the session ended reads "Done · session ended, not spoken".
- All tasks live on the Tasks page in the sidebar.

**Canvases** — charts, choice cards, presentations and the like that the background produced. Click Use
enlarged to enlarge; click ★ to save one as a template so the background can reproduce it later. Try asking
"show it on a canvas".

### 6.5 The voice bar

Left to right:

- **Timeline**: the last 60 seconds of state (listening, speaking, tool calls, thinking). The small arrow
  expands it into five tracks (picture / voice / tool events / AI spoken / AI behind the scenes).
- **Level bar**: moves while you speak.
- **Mute / unmute**: the session keeps running; your voice simply stops being sent (the audio clock never
  stops).
- **Audio devices**: as on the start page.
- **Camera**: Open camera / Close picture.
- **Interrupt**: makes the assistant stop talking immediately. You can also just start speaking.
- **Text box**: type a message. While the model is preparing it reads "Preparing the voice model; you can talk
  once it connects". If the current voice model has no text input the box is greyed out with the reason.
- **Upload image**: JPEG, PNG or WebP, up to 5 MB.
- **"⋯" More**: Share screen, Share screen + camera (composed into one frame for the model).
- **End session**: at the far right.

### 6.6 Camera, screen and the video window

![The video window, badged "Sending to model · 1 fps", draggable](./assets/readme/chat-video-screen-share-en.png)

- Drag the window to move it; double-click to enlarge and again to restore; drag the bottom-right corner to
  resize.
- On the window you can switch source (camera / screen / screen + camera), mirror the camera, or close the
  picture.
- **Present enlarged** goes full screen with only the picture; Esc or Exit presentation returns (the desktop
  app uses native full screen).
- If you started without video you can still turn it on midway: "Switch to a video session" appears. It pauses
  for a few seconds, previous conversation is carried over as memory, and background tasks keep running.
- Frames are **one per second of audio**, locked to the audio clock rather than a timer, so a backgrounded
  window cannot starve it.

### 6.7 Approval cards and questions

When the background needs a decision it shows a card: on the conversation page the card appears inside the
matching task card in the right rail; on any other page it appears above the session dock in the bottom-right
corner. Only one card shows at a time; if more are waiting the card says "Next: … · shows after this one". A
task that is still running after the session ended still reaches you this way.

**"Background needs your permission"** — the background wants to do something the current tier requires
permission for; the card says what:

- **Allow once**: this one time only.
- **Allow for this session**: the same tool will not ask again in this session.
- **Deny**: it will not do it; the background finds another way or tells you it could not.
- A countdown runs, 60 seconds by default; **a timeout counts as deny**. The voice model also asks out loud,
  and saying "yes" is the same as Allow once.

**"The background has a question"** — it needs you to choose:

- Marked single choice or multiple choice; pick answers, or type your own under "Or type your own answer" and
  click Send to background.
- **Let it decide** hands the choice back to the background.
- You can also just say the answer out loud.
- It waits 120 seconds by default; with no answer it continues on the default and asks you for anything truly
  required.

### 6.8 Leaving the conversation page: the session dock

You can move to other pages (Tasks, Artifacts…) while a session runs; it does not disconnect. A small session
dock appears in the bottom-right: it shows that recording is on, the level and the latest words. Expanded, it
can mute, interrupt, toggle the camera, share the screen and end the session; approval and question cards also
appear above it. "Back to session ›" returns to the conversation page. The dock can be dragged and collapsed
into a dot.

### 6.9 Ending a session

**End session** asks "End this session?":

- Nothing running in the background: just End session. Recordings and the conversation are kept.
- Background tasks still running, choose one:
  - **Let background finish, end session**: tasks keep running and their results land in Artifacts and Tasks;
    you are reminded once before the next session, but nothing is spoken again.
  - **Stop background tasks and end**: reasoning and tool execution are interrupted immediately; completed
    steps stay in the trace.

The voice session disconnects at once; the conversation stays in the sidebar and can be replayed.

## 7. Settings › Models & endpoints

Open it from Settings in the sidebar; it is the first group on the left.

![The model list: click a row to use it; edit, test and delete on the right](./assets/readme/duplex-models-en.png)

Top to bottom:

1. **The readiness checklist**: only when something required is missing; every row takes you to the fix.
2. **The foreground voice model card**: the voice models you added.
3. **The background task model card**: the task models you added.
4. **More model capabilities**: speech-to-text, embedding memory search, task routing and so on. Usually left
   alone.

### 7.1 Working with the list

One model per row. The one in use sorts first and is marked "In use".

- **Click a row to use it** (or the Use that appears on hover). The app confirms and it takes effect on the
  next connection.
- Three icons on the right of each row:
  - **Edit**: change that model's settings.
  - **Test connectivity**: tries this row's settings and shows the result inline — "Reachable · 120ms" or
    "Unreachable: reason". It does not touch the settings in use.
  - **Delete**: removes it from the list only; a running configuration is unaffected. Deleting the active one
    is fine too — pick another afterwards.
- Long lists show the first few rows; Show all N expands.

### 7.2 Editing a model

Edit opens an editor titled "Edit · name". When you are done:

- **Test connection** tries the values on the page.
- **Save** stores it in the list.
- **Save & use** stores it and switches to it immediately.
- **Delete** removes it from the list.
- The back link at the top-left returns to the list.

Advanced settings on the card header hold finer parameters (generate audio, reference audio, queue gating,
decoding policy and so on). They rarely need changing.

### 7.3 Adding a voice model

Click Add model at the top-right of the card (or in the middle when the list is empty). The fields are described
in [4.1](#41-the-voice-model-required). The provider decides the dialect and default endpoint; MiniCPM-o needs
your own WS address; the reference audio is its voice.

### 7.4 Adding a task model

Click Add model, pick a provider preset, supply the key. The fields are described in
[4.2](#42-the-task-model-required). For your own or any other compatible service, choose OpenAI-compatible
(custom) and enter the full `/v1` endpoint and model name.

### 7.5 The other settings groups

| Group | What is in it |
| --- | --- |
| Voice | Pick a preset voice, or import / record your own; only models that support custom voices use it |
| Conversation | How sessions connect and how memory carries over between sessions |
| System prompts | The prompts for the voice model and the task model; rarely changed |
| Permissions & security | Permission tier, the command allowlist and block rules, the speaker lock that only listens to you |
| Data & privacy | How long conversations and recordings are kept; where the data directory, config file and logs are; export settings |
| Appearance | Liquid Glass / Standard, transparency, nine palettes, interface language |
| Desktop pet | Role, visibility and mouse behaviour (desktop app only) |
| Browser reading companion | Enable switch, export the Chrome extension, connection status |
| Developer | Diagnostics and developer options, not needed day to day |
| About & updates | Version, check for updates, rerun the setup guide, open in browser |

## 8. The other pages

The sidebar, top to bottom: New session, the search box (searches conversations and artifacts), the
conversation list, the page entries (Tasks / Artifacts / Canvases / Memory / Capabilities / Automation /
Settings) and the status row. The desktop app adds a Coding front door entry.

- **Conversation list**: the current session on top, history grouped below. Right-click a session (or use the
  "⋯" at its end) to Keep (protect it from automatic cleanup), Archive (hide it, restorable at any time), Move
  to group or Delete.
- **Status row**: shows the voice link. Open it for Readiness — every check, each taking you to its fix, plus
  Rerun the setup guide.

### 8.1 Tasks

![Tasks: background tasks grouped by conversation, with step counts, elapsed time and failure reasons](./assets/readme/tasks-en.png)

The work the background did for you, grouped by conversation. The top switches between Background tasks, To-do
and Scheduled:

- **Background tasks**: filter by conversation, running only, or failures; click a row for details. A running
  task can be stopped at any time, a failure says why, and "Worth a look" in the right rail singles out what did
  not go through.
- **Scheduled**: create a scheduled task and the background does something at the appointed time (a morning
  news summary, say) without you being there.
- **To-do**: items the background noted during tasks, plus any you add yourself.

The background can also spawn **sub-tasks** (which it completes itself) and **sub-agents** (local Claude Code,
Codex and other CLIs); progress and approvals come back here and to the conversation page. How each CLI is
wired, and its limits, is in [sub-agents.md](sub-agents.md).

### 8.2 Artifacts

![Artifacts: notes, artifacts, command output and photos filed by day, each tagged with the task that made it](./assets/readme/outputs-en.png)

What the background produced: artifacts, notes, command output and photos, filed by day. Search full text and
semantics at the top, or filter by type. Click an entry for details on the right; each card names the task it
came from.

### 8.3 Canvases

![The canvas template library: saved custom pages and official presets, rendering live on their cards](./assets/readme/canvas-en.png)

Reusable interactive canvas templates. Templates saved from a conversation or created here with New template
appear here, so the background can reproduce the same shape later.

- Filter by All / Official / Ready to run / Needs data.
- Open a card to run it, read its code or edit it.
- "Restore official templates" under More puts edited official templates back to factory.

### 8.4 Memory

![Memory: the L1 essentials and the L2 distilled layer](./assets/readme/memory-en.png)

What the assistant remembers: the top half is L1, compact facts about you injected into the prompt under a
token budget; the bottom half is L2, the searchable distilled layer kept for the background and retrieval.
Search and inspect here; Settings at the top-right adjusts memory parameters.

Which memory a session uses is decided by Memory space in the start page's session options. Retrieval is BM25
plus vectors fused with RRF, all in one SQLite file on this machine.

### 8.5 Capabilities

![Capabilities: tools for the foreground and the background, plus MCP servers, sub-agents and hot-registered tools](./assets/readme/capabilities-en.png)

Controls which tools each side may use.

- **Foreground tools / Background tools**: every tool has three independent switches (foreground, background,
  skill), a description you can rewrite, and a detail row to open.
- **MCP servers**: external tool services over stdio and streamable HTTP. Add MCP server accepts a
  configuration pasted straight from Claude Desktop, Cursor or VS Code.
- **Sub-agents**: the background can hand heavy work to local command-line agents (Claude Code, Codex,
  DeepSeek Harness and others); their questions and approvals come back to you.
- **Hot-registered**: drop a directory with a manifest into `tools/dynamic/` and it is discovered and left
  pending until you approve it. The approval is bound to the manifest hash.

### 8.6 Automation

Reflexes that skip the models: when a condition matches, speak, call a tool or start a background task
directly.

- **Rules**: create one with New rule; a trigger can be a spoken keyword, a schedule or a bus event. Rules the
  background proposes are always created **disabled** and a person switches them on.
- **Wake & face**: the state of the wake word and face trigger, plus keyword editing. The wake-word model ships
  with the app. Face triggers require fetching the weights yourself under InsightFace's licence — this
  repository does not ship them (see
  [THIRD-PARTY.md](../THIRD-PARTY.md#2-face-recognition-weights-are-not-distributed)). Leaving face triggers
  unconfigured affects nothing else.
- **Hit log**: what happened when a rule fired.

### 8.7 Desktop pet

A small character in the bottom-right corner, on by default in the desktop app. Click it to start a voice
session — the same session as the conversation page.

- **Left click**: start talking; while it is speaking, click to interrupt.
- **Press and drag**: move it.
- **Right-click menu**: Start / end conversation, Interrupt, Mute / unmute the microphone, Show / hide the main
  panel, Open the conversation page, Role, Size, Always on top, Hide pet, Pet settings…, Quit CPM-o Desktop.
- While the pet is shown, closing the main window only hides it; the Dock icon or Show main panel brings it
  back. ⌘Q really quits.
- One voice session at a time: if the session is in the main panel, clicking the pet brings the panel forward;
  if it is in the pet, the main panel can only watch.

It ships with **Orb**, our own canvas-rendered character; works out of the box. Live2D characters are supported
too — bring your own Cubism 4/5 Core runtime and role package: see [pet-live2d.md](pet-live2d.md) and
[desktop-pet.md](desktop-pet.md). Showing on every desktop / full-screen space is macOS only.

### 8.8 Browser reading companion

Off by default. Turn on one switch and export a Chrome extension, and the page you are reading can be explained
section by section, highlighted as it is discussed and toured step by step; the background can also read long
articles, translate and act on the page.

Installing the extension (once):

1. Settings › Browser reading companion › Export extension; it is written to a folder in your Downloads.
2. Open `chrome://extensions` in Chrome and turn on Developer mode.
3. Click Load unpacked and choose the exported folder.

The bridge is a local WebSocket bound to `127.0.0.1`, with a token and an origin check. Details, and why it is
not MCP, are in [reading-companion.md](reading-companion.md).

## 9. Coding front door

![Coding front door: the transcript on the left, the live run on the right — thinking, shell, reads and the lines each edit touched](./assets/readme/demo-coding-front-door-poster-en.png)

A second, purpose-built screen where you only talk. The voice model is still the only thing you address, but
here delegated work goes straight to a **coding agent on your machine** — Claude Code, Codex, DeepSeek Harness,
Grok, OpenCode, OpenHands — inside a workspace you registered. What comes back is one spoken sentence; the full
transcript, diffs and terminal are on screen if you want them.

- **Entry**: Coding front door in the sidebar; in the desktop app it opens in the same window.
- **Register a workspace first**: Add workspace in the left column and pick a project folder (the filesystem
  root and your whole home directory are rejected — go into an actual project). You can give a workspace
  aliases that are easy to say. You can skip this; the agent then runs in a scratch directory.
- **Say which project and which agent**, or let it pick: it matches names (including the ones speech-to-text
  tends to mangle) against your workspaces and enabled agents, and resumes the session you were last in rather
  than starting over.
- **Approvals fit the medium.** Low and medium risk can be approved out loud, and a spoken yes grants exactly
  one use — never a standing permission. High risk always requires a click. The default permission tier is
  Auto: routine reads, writes, commands and network access inside the workspace run on their own and only high
  risk raises a card.
- **Swap agents mid-session.** Hand the turns the new agent has not seen, plus the uncommitted changes, over to
  it — your work is never rolled back for you.
- **Isolate when you want to.** A workspace runs either directly in its directory or in a per-session
  `git worktree` (first turn creates a `cpmo/<title>-<id6>` branch). A worktree session can be merged back into
  the main directory's current branch; on conflict the merge is rolled back and the files are listed.
- Turns in one session are serialized; different agents in the same directory are not forced to wait for each
  other. Overwriting each other's files is then your risk — if you want isolation, make the workspace a git
  repository and use a worktree.
- The interface is English and Chinese for now.

The whole path — workspaces, spoken targets, hand-off, approvals, spoken summary — is described in
[coding-front-door.md](coding-front-door.md).

## 10. FAQ

### 10.1 Can't open the app on macOS, or macOS says it cannot verify the developer

Official packages are signed and notarized and open with a double-click. Seeing this usually means you built
the app yourself or use an unsigned build:

1. In Finder, **right-click › Open**, then click Open.
2. Still blocked: System Settings › Privacy & Security, scroll to the bottom, and click Open Anyway for the
   blocked app.
3. Launching straight from the installer volume, or opening a build intermediate (one without the bundled Node
   and interface assets) as if it were the app, also fails — drag the real `.app` into Applications first.

### 10.2 It stops on an error page after launch

The splash page states the reason ("The local service exited unexpectedly", "The installation is incomplete").
The error page offers Open download page and Open logs:

1. Open the log and read the last few dozen lines.
2. On Linux, "incomplete installation" usually means a partial extraction or a `.deb` installed with
   `--no-install-recommends`; reinstall.
3. Otherwise download the package again and reinstall. When reporting, include the error text and the log.

### 10.3 I'm talking and nothing happens

1. Check Audio devices: is the right microphone selected, and does the level bar move when you speak?
2. Check the voice bar: are you muted? Click Unmute.
3. Speakers plus a laptop microphone echo and can make the model stop answering: use headphones, or set echo
   cancellation to Auto / Always on.
4. Microphone permission denied: re-enable it as in [3.3](#33-re-enabling-a-permission-you-denied), then quit
   and reopen the app.
5. Open Settings › Developer › Monitoring and look at `uplink_rms`: all zeros means audio never reaches the
   pipeline.

### 10.4 Can't connect to the voice model

The page says "Can't connect to the voice model" with the real reason. Check in order:

1. **Endpoint**: is the WS URL right, do `ws://` / `wss://` and the port match the deployment, and is the
   other end actually listening?
2. **Dialect**: a mismatch with the deployment usually means immediate rejection or odd behaviour after
   connecting.
3. **Auth**: a token-protected deployment without a token, or an expired one. Skip TLS verification is only for
   self-signed certificates.
4. **Reference audio**: with Generate audio on, a missing TTS prompt audio file, a bad path or an unreadable
   format stops the session from starting. The error names the setting.
5. **The other end is not ready**: the gateway is reachable but the model worker behind it is not started,
   still warming up or gone. A first connection closed with 1011 usually just needs one reconnect.
6. Click Retry. If it still fails, click Details and report the reason.

Two other messages:

- **"The voice model channel is in use"**: only one voice session is allowed. Check whether the pet or another
  window already has a session and end it first.
- **"Voice model not configured"**: the foreground model is not connected yet. Add one under Settings › Models
  & endpoints.

### 10.5 Background tasks fail

- The start page says "Can't start yet: task model is not ready": add a task model under Settings › Models &
  endpoints.
- Authentication failure (401 / 403): the key is wrong or expired; fetch a new one and click Replace.
- 404 / model not found: the model name does not match the endpoint. The Anthropic protocol is chosen
  automatically from the `claude` prefix.
- Timeouts / connection refused: check the network and the endpoint; for local Ollama, confirm the service is
  running on the right port.
- View trace on the task card shows each step's input and output; the failing step usually states the reason
  outright.

### 10.6 Where the logs are

```text
~/.cpm-harness/logs/desktop.log
```

Ways to open it:

- Menu › View › Open logs (on Linux / Windows it is under File);
- Settings › Data & privacy › Data locations, the Logs row, then Reveal in Finder (Explorer on Windows, Open
  containing folder on Linux);
- On a failed start, Open logs on the error page.

When reporting a problem, attach this file (you can remove lines containing keys).

### 10.7 How updates work

- **When an update feed is configured** (the distributor gave this build one): the app checks at launch and
  periodically. A new version shows in the bottom-right as "Version x.y.z available" with Update now, Later and
  Skip this version. You can also check manually: menu › CPM-o Desktop › Check for updates…, or Settings ›
  About & updates › Check for updates. After download and verification, Install & restart replaces the app
  (macOS only; Linux and Windows show manual instructions).
- **When no update feed is configured** (builds you made yourself, or ones the distributor left unconfigured):
  About says "This build has no update feed", and Check for updates is not shown. Download the new version from
  wherever you got this one and install over it — **your data in `~/.cpm-harness` is not touched**.
  - macOS: quit the app and drag the new `.app` into Applications, replacing the old one.
  - Linux: `sudo apt install ./…` with the new `.deb`, or replace the portable directory.
  - Windows: quit the app and run the new installer.

On the first launch after an update, if the installer is still in Downloads the app offers to delete it. Tick
Remember my choice to stop being asked, or set it under About & updates › Installer after installing to Ask,
Delete automatically or Keep.

### 10.8 Data, backup and uninstalling

- **Backup**: copy the whole `~/.cpm-harness` directory (conversations, memory, recordings, artifacts and
  configuration). Copying the SQLite file while the app runs can produce an inconsistent snapshot, so quit
  first.
- **Moving to a new machine**: install the app, put the data directory back in the same place, and start it.
- **Uninstall**: macOS, drag the app to the Trash; Linux, `sudo apt remove cpmo-desktop` (delete the portable
  directory for the archive); Windows, uninstall from Settings › Apps. **Uninstalling keeps the data
  directory**; delete `~/.cpm-harness` yourself if you want it gone.

### 10.9 Does my voice or picture leave the machine?

Only to the voice-model endpoint you configured — that is the whole point of the foreground model. Speech-to-
text, wake-word matching, speaker verification, memory and the database are local by default, and hosted
alternatives are opt-in choices you make in settings. The camera and screen send frames only while the video
channel is on in a session (one frame per second), and stop when you turn it off.

### 10.10 Why was it called CPM Harness?

CPM Harness was this app's former name; it is now CPM-o Desktop, the same application. The name changes after an
update, and your data and settings are kept.

## 11. Platforms and known differences

| Platform | Artifact | Signing | How far it has been verified |
| --- | --- | --- | --- |
| macOS, Apple silicon | `.dmg` | Developer ID signed, notarized and stapled (macOS 13+) | real hardware |
| macOS, Intel | `.dmg` | same certificate | run under Rosetta: startup, bundled runtime, interface, start page; not on Intel hardware |
| Linux x86_64 | `.deb` and portable `.tar.gz` | unsigned | installed into clean Ubuntu 22.04 / Debian 12 containers, smoke-tested, the real shell started under Xvfb; not a real desktop (Wayland and proprietary GPU drivers are not covered) |
| Windows x86_64 | per-user NSIS installer | unsigned | static checks only (PE structure, imported DLLs, `.node` architecture, path length); **not verified on real hardware — treat it as experimental** |

**Things that are fuller on macOS** (elsewhere they degrade with an explanation rather than failing silently):

- in-app install-and-restart updates;
- the desktop pet on all desktops / full-screen spaces;
- system default audio device and loudspeaker echo detection;
- the one-click shortcut to system sound settings;
- revealing a file selected in the file manager (Linux only opens its folder);
- in-app screen sharing (macOS 15+; Linux unsupported);
- scanning the working directory of local agent processes (unsupported on Windows).

Also: face triggers work on Apple-silicon Macs (weights fetched by you under their licence) but **not on Intel
Macs**, because upstream no longer ships macOS x64 prebuilds. On a Linux machine without CJK fonts the Chinese
interface renders as boxes; the `.deb` recommends a CJK font package, so install one yourself if you used
`--no-install-recommends` or the portable archive.

Per-platform details and building it yourself are in [multiplatform.md](multiplatform.md).

## 12. Feedback, contributing, licence

- Check the [FAQ](#10-faq) first; when opening an issue, attach the log and the steps to reproduce.
- Issues and pull requests are welcome — please read [CONTRIBUTING](../CONTRIBUTING.md) first. Small, focused
  changes are easier to review and integrate than large reorganizations.
- For security problems, do not open an issue — see [SECURITY](../SECURITY.md).
- Licensed under [Apache License 2.0](../LICENSE). Bundled third-party assets and their licences are listed in
  [NOTICE](../NOTICE); [THIRD-PARTY.md](../THIRD-PARTY.md) has the per-file provenance, the upstream licence
  texts in full, and what is deliberately **not** shipped with this repository (the face-recognition weights,
  the Live2D runtime and characters).
