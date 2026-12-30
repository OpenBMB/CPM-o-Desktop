<div align="center">

<img src="desktop/icon/icon-1024.png" width="112" alt="CPM-o Desktop" />

<h1>CPM-o Desktop</h1>

<a href="https://openbmb.cn/application/cpm-o-desktop">官方网站</a>

<p><b>CPM-o Desktop 是面向全双工全模态模型 MiniCPM-o 5.5 的桌面端 Agent Harness。</b></p>

[![直接下载安装包](https://img.shields.io/badge/%E7%9B%B4%E6%8E%A5%E4%B8%8B%E8%BD%BD%E5%AE%89%E8%A3%85%E5%8C%85-2ea44f?style=flat-square&logo=github&logoColor=white)](https://github.com/OpenBMB/CPM-o-Desktop/releases)

[News](#news) · [项目简介](#项目简介) · [核心能力](#核心能力) · [演示与评测](#演示与评测) · [快速开始](#快速开始) · [常见问题](#常见问题) · [社区](#社区) · [引用](#引用) · [许可证](#许可证)

[English](README.md) · 简体中文

</div>

## News

- **2026-12-30** · 💻 Apple 芯片 Mac 现已支持[一键本地部署 MiniCPM-o 5.5 Q4_K_M](docs/local-o55.md)，建议使用 32 GB 统一内存。
- **2026-12-30** · 🎙️ [LivePilot](docs/livepilot-cua.md) 为 macOS 带来类似 Skydive 的全双工电脑操作（CUA）体验。
- **2026-12-29** · 🤗 MiniCPM-o 5.5 权重已开源，可从 [Hugging Face](https://huggingface.co/openbmb/MiniCPM-o-5_5) 或 [ModelScope](https://modelscope.cn/models/OpenBMB/MiniCPM-o-5_5) 下载。

## 项目简介

**CPM-o Desktop** 是面向 MiniCPM-o 5.5 的开源 Agent 框架（Harness），包含本地运行时和桌面客户端。它支持 Agent 同时处理语音、视频、文字和事件。即使正在执行多步任务、调用工具或与子 Agent 协作，Agent 也能保持实时对话，随时响应用户的打断和追问。

开发者可以接入自己的模型服务，通过插件和 MCP 扩展工具，复用框架内置的任务管理、记忆检索和权限控制。桌面客户端支持查看对话、任务进度和工具调用，方便追踪和调试从用户请求到最终回复的完整过程。

### 架构

CPM-o Desktop 通过异步消息总线将实时对话与任务执行分开。后台进行多步推理或等待工具返回时，前台仍能听说、响应打断并接收新指令。

<img src="docs/figures/cpmo-harness-main-zh.svg" width="100%" alt="前台 MiniCPM-o 5.5 持续听说，后台任务模型调用工具和子 Agent。两者通过异步消息总线传递请求、进度和结果。" />

- **前台**：MiniCPM-o 5.5 持续处理音频、视频、文字和事件，边听边说，响应打断，并直接调用轻量工具。
- **后台**：独立的大语言模型将复杂任务拆成多个步骤，编排工具，调度本机的[子 Agent](docs/sub-agents.md) 协作。
- **消息总线**：前台通过 `delegate_task` 发出请求后继续听说。用户的补充要求和取消指令按任务分发，后台通过同一条总线发回进度、问题和可直接播报的摘要。

音频处理、任务路由与插件接口详见[架构设计](docs/architecture.md)。

## 核心能力

| 能力 | 使用方式 |
| --- | --- |
| 全双工对话 | 在同一会话里共享摄像头或屏幕，随时打断语音回复，也能切换到文字。可用[本机语音识别](docs/asr.md)生成转写。 |
| 全双工电脑操作（CUA） | [LivePilot](docs/livepilot-cua.md) 一边操作 Mac，一边听你说。先说「打开下载文件夹」，趁窗口打开时接着说「把最新的两份 PDF 并排显示」。执行中也能用语音改口、暂停或叫停。 |
| 任务管理 | 给进行中的任务追加要求，并行启动其他任务，查看工具调用或停止任务。后台需要确认细节时，可语音回答或在屏幕上点选。 |
| 工具与插件 | 通过 Cordis 插件扩展功能，接入 MCP 服务，或在 `tools/dynamic/` 下动态注册工具。新工具经审核后启用。 |
| 本机 Agent | 通过 ACP 接入 Codex、Claude Code 等命令行 Agent，在已登记的工作区中运行，也可用 Git worktree 隔离改动。 |
| 记忆与检索 | 前台只加载[精简记忆](docs/foreground-memory.md)，后台通过 SQLite 中的关键词和向量检索查找历史笔记与成果。 |
| 权限与诊断 | 工具调用可单次批准、会话内批准或拒绝。通过总线消息、工具日志和各阶段耗时，追踪从任务委派到语音回复的全过程。 |

<details>
<summary><b>界面一览</b> · 对话、任务、工具、记忆等</summary>

<img src="docs/assets/readme/chat-overview-zh.png" width="100%" alt="对话页：转写旁边显示后台任务、授权卡和提问卡" />

<table>
  <tr>
    <td width="50%" valign="top"><b>任务</b><br/>
      <img src="docs/assets/readme/tasks-zh.png" width="100%" alt="任务页：后台任务按会话归组，显示步骤数、耗时、停止按钮与失败原因" />
    </td>
    <td width="50%" valign="top"><b>工具与插件</b><br/>
      <img src="docs/assets/readme/capabilities-zh.png" width="100%" alt="能力页：前台工具、后台工具、MCP 服务与子智能体的开关" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>成果</b><br/>
      <img src="docs/assets/readme/outputs-zh.png" width="100%" alt="成果页：笔记、工件、命令输出按天归档" />
    </td>
    <td width="50%" valign="top"><b>记忆</b><br/>
      <img src="docs/assets/readme/memory-zh.png" width="100%" alt="记忆页：L1 精简信息、L2 汇总提炼层与压缩状态" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>画布</b><br/>
      <img src="docs/assets/readme/canvas-zh.png" width="100%" alt="画布模板库：正弦波演示、选择卡、折线图、饼状图、柱状图" />
    </td>
    <td width="50%" valign="top"><b>摄像头与屏幕共享</b><br/>
      <img src="docs/assets/readme/chat-video-screen-share-zh.png" width="100%" alt="对话页上叠着视频小窗，屏幕共享画面以 1 fps 送入模型" />
    </td>
  </tr>
</table>

截图使用演示数据。还可以按需启用[浏览器伴读](docs/reading-companion.md)或[桌宠](docs/desktop-pet.md)。

</details>

<details>
<summary><b>前台模型支持</b> · MiniCPM-o 5.5、GPT-Live、MOSS Live、Gemini Live 和 Qwen-Omni Realtime</summary>

适配层将各家的协议转换成统一的内部事件。前台模型切换后在下一次会话生效，后台模型无需重新配置。

<img src="docs/assets/readme/duplex-models-zh.png" width="100%" alt="MOSS Live 语音模型端点编辑页，服务商下拉展开：MiniCPM-o、OpenAI GPT-Live、MOSS Live、Gemini Live 和 Qwen-Omni Realtime" />

| 服务商 | 协议 | 工具与委派 | 视频 |
| --- | --- | --- | --- |
| MiniCPM-o | `semantic-v5` | 前台工具与任务委派 | 支持 |
| OpenAI GPT-Live | `gpt-live` | 仅支持任务委派 | 不支持 |
| MOSS Live | `moss-live` | 前台工具与任务委派 | 支持 |
| Gemini Live | `gemini-live` | 前台工具与任务委派 | 不支持 |
| Qwen-Omni Realtime | `qwen-omni-realtime` | 前台工具与任务委派 | 不支持 |

</details>

<details>
<summary><b>长期多模态记忆</b> · 原始音视频存档、异步文本压缩、混合检索与跨会话记忆交接</summary>

原始的音频、视频、消息与事件可按需存档在本机；已提交的对话由后台异步压缩成精简的 L1 画像和可检索的 L2 摘要，检索同时支持关键词与向量。长会话接近语音模型的上下文上限时，会在自然停顿处整理旧对话、预热新的语音连接并带着记忆无缝接管，会话连续不断，没有固定轮数上限。

<img src="docs/assets/readme/long-memory-zh.png" width="100%" alt="记忆页：长期记忆事件、L2 汇总提炼层与索引健康，以及两个会话的前台会话记忆压缩状态" />

存档、压缩与交接细节见[前台记忆与会话切换](docs/foreground-memory.md)。

</details>

<details>
<summary><b>浏览器伴读</b> · 在你自己打开的 Chrome 网页上，边讲边高亮、分步导览</summary>

在**设置 → 浏览器伴读**中启用并导出 Chrome 扩展，加载一次即可。对话时，MiniCPM-o 5.5 能读取你当前打开的网页，边讲解边高亮、分步导览；后台还能读长文、翻译网页，并在你授权后代为操作页面。

<img src="docs/assets/readme/reading-companion-zh.png" width="100%" alt="设置 › 浏览器伴读：已启用，等待扩展连入 127.0.0.1:18931，含导出扩展按钮与三步安装指引" />

安装、权限与诊断见[浏览器伴读](docs/reading-companion.md)。

</details>

<details>
<summary><b>指令模式</b> · LivePilot 边听边操作，随时可以改口</summary>

在**设置 → 桌宠 → 桌宠模式**中选择「指令操作」，再将控制方式设为 **LivePilot**。MiniCPM-o 5.5 持续听你说话，后台模型同时查看当前窗口、点击、输入并核对结果。你可以随时补充下一步，或说「等等，改成……」调整目标。手动接管键鼠会暂停操作，按 Esc 可停止。

也可以使用默认的本地语音识别模式，或由 MiniCPM-o 5.5 直接控制的 Freefall 模式。配置和示例见 [LivePilot 使用说明](docs/livepilot-cua.md)。

<img src="docs/assets/readme/command-mode-zh.png" width="100%" alt="设置 › 桌宠：桌宠模式下拉展开，可选「语音对话」与「指令操作（不出声）」，右侧为模式说明" />

需要 macOS 桌面客户端和辅助功能权限。LivePilot 可以只读取辅助功能控件；如需截图，请在 macOS 14 或更高版本中授予屏幕录制权限。详见[桌宠](docs/desktop-pet.md)与 [CUA 配置参考](docs/config-reference.md#cua)。

</details>

## 演示与评测

### 应用演示

<table>
  <tr>
    <td width="50%" valign="top">



<p><b>日常使用</b>：在桌面端与 MiniCPM-o 5.5 对话：边听边说、随时打断、语音分派任务。</p>
</td>
<td width="50%" valign="top">



<p><b>用语音改代码</b>：「把背景里的山换成海滩，再加几棵椰子树。」MiniCPM-o 5.5 应声后，将修改要求交给本机的编程 Agent。它修改动画时，你可以继续对话，也可以在 <a href="docs/coding-front-door.md">Coding 前台</a>查看转写、代码差异和终端输出。</p>
</td>
  </tr>
</table>

### 从桌面到硬件

以下硬件版本基于 CPM-o Desktop 演化而来，重点展示 MiniCPM-o 5.5 的能力。

<table>
  <tr>
    <td width="50%" valign="top">



<p><b>手势控制扫地机</b>：视频模式下连续手势识别，按设定手势自动控制扫地机。</p>
</td>
<td width="50%" valign="top">



<p><b>宇树机器人：前进与后退</b>：与 MiniCPM-o 5.5 全双工语音对话，控制机器人前进与后退。</p>
</td>
  </tr>
</table>

## 快速开始

在 Apple Silicon 上，可在「设置 → 模型与端点」[一键部署本地 MiniCPM-o 5.5 Q4_K_M](docs/local-o55.md)。下载约 23 GiB，含转换建议预留 50 GiB。macOS 桌面指令操作见 [LivePilot 使用说明](docs/livepilot-cua.md)。

从 [Releases](https://github.com/OpenBMB/CPM-o-Desktop/releases) 下载桌面安装包，或从源码启动 Web 界面。macOS、Linux 的系统要求及 Windows 实验性支持情况见[平台说明](docs/multiplatform.md)。

### 从源码运行

建议使用与发布构建一致的 Node.js 22.23.3 和 pnpm 11.7.0。服务端从 `dist/` 加载核心包，首次启动开发服务器前需要先构建。

```sh
git clone https://github.com/OpenBMB/CPM-o-Desktop.git
cd CPM-o-Desktop
pnpm install
pnpm -r build
pnpm dev
```

打开 <http://localhost:46173>。[Coding 前台](docs/coding-front-door.md)的开发地址是 <http://localhost:46180>。如需构建原生应用，参见[桌面端打包指南](desktop/README.md)。

### 开始语音会话

通过面壁智能模型开放平台接入 MiniCPM-o 5.5 实时 API。[查看 MiniCPM-o 5.5 模型详情](https://platform.modelbest.cn/console/models/MiniCPM-o-5.5)

在 **设置 → 模型与端点** 中配置自己的模型服务：

1. **前台语音模型**：选择 MiniCPM-o，填写部署服务的 WebSocket 地址，选择匹配的协议。点击「测试连接」，再点「保存并使用」。
2. **后台任务模型**：填写兼容 OpenAI 的 API 基础地址、模型名和 API Key，点击「保存并使用」。
3. 回到开始页，点击麦克风并允许访问。可以试着打断一次回复，再在后台任务执行时追加要求。

首次启动会自动创建 SQLite 数据库。数据和设置保存在 `~/.cpm-harness`，Windows 上为 `%USERPROFILE%\.cpm-harness`。音频会发送到你选择的语音端点。文件配置与可选服务见[配置参考](docs/config-reference.md)。

### 语言

界面内置简体中文、English、Français、Русский、日本語、한국어 六种语言。随应用打包的语言包（位于 `apps/admin-web/public/locales/`）同样会出现在语言菜单中，并在系统语言匹配时自动生效——例如随包提供 `pt-BR.json` 后，在 `pt-BR` / `pt-*` 系统上无需设置即可自动选中。我们不会为每种语言都内置发版，你可以自行提供翻译文件。

添加其他语言（例如 `pt-BR`）：

```sh
pnpm i18n:template en --out pt-BR.json
mkdir -p ~/.cpm-harness/locales
mv pt-BR.json ~/.cpm-harness/locales/pt-BR.json
```

先修改 `native`、`english` 并翻译各条文案（带参数的文案用 `{0}`、`{1}`… 占位符）。刷新页面后，该语言会出现在语言菜单中；系统语言匹配时自动选中（如 `pt-BR` 或其他 `pt-*` 标签），缺失项回落英文。`~/.cpm-harness/locales/` 下的同名文件会覆盖随包文件；Windows 用户目录为 `%USERPROFILE%\.cpm-harness\locales`。文件格式、模板命令与限制见[语言与翻译](docs/languages.md)。

### 常见问题

<details>
<summary><b>连接测试失败，或者刚连上就断。</b></summary>

<br/>

先检查端点地址和协议。如果网关可达，后端模型服务可能仍在启动或已经下线。确认服务就绪后再试。如果首次连接以 `1011` 断开，可以先重连一次。

</details>

<details>
<summary><b>说话没反应。</b></summary>

<br/>

先查麦克风权限（浏览器和系统各一道）。再看「设置 › 诊断 › 监控」里的 `uplink_rms`，全零说明音频根本没进链路。
另外确认没处于静音。

</details>

<details>
<summary><b>刷新页面后会话没了。</b></summary>

<br/>

这是预期行为：双工会话与连接同生命周期，刷新即结束。回开始页重开一个即可，历史会话仍在左侧、可以回放。

</details>

<details>
<summary><b>我的声音会被传出去吗？</b></summary>

<br/>

音频会发送到你配置的语音模型端点。如果端点在远程服务器上，音频就会离开本机。语音转写、唤醒词检测、声纹核验和数据库存储默认都在本机完成。如果开启托管转写，音频也会发送给相应的服务商。

</details>

## 引用

如果你的研究使用了 CPM-o Desktop，可使用以下 BibTeX 条目引用本项目。

```bibtex
@misc{cpmo_desktop,
  author = {{ModelBest Inc}},
  title  = {{CPM-o Desktop: An Open-Source Full-Duplex Omni Agent Harness for MiniCPM-o 5.5}},
  year   = {2026},
  url    = {https://github.com/OpenBMB/CPM-o-Desktop}
}
```

## 许可证

CPM-o Desktop 采用 [Apache License 2.0](LICENSE)。第三方许可、素材来源和需单独获取的组件见 [NOTICE](NOTICE) 和 [THIRD-PARTY.md](THIRD-PARTY.md)。

## 💬 联系我们

- 关于技术问题及功能请求，请提交 [GitHub Issues](https://github.com/OpenBMB/CPM-o-Desktop/issues/new/choose)。报告故障时，请附上平台、应用版本和复现步骤。
- [贡献指南](CONTRIBUTING.md)列出了开发流程和测试命令。感谢所有[贡献者](CONTRIBUTORS.md)。
- 安全问题请按 [SECURITY.md](SECURITY.md) 中的方式私下报告。
- 欢迎加入我们的社区与我们交流：

<table width="100%">
<tr>
<td width="50%" align="center"><b>飞书交流群</b></td>
<td width="50%" align="center"><b>Discord 社区</b></td>
</tr>
<tr>
<td align="center"><img src="docs/assets/readme/qr/qr-feishu.png" width="200" alt="飞书二维码"/></td>
<td align="center"><img src="docs/assets/readme/qr/qr-discord.png" width="200" alt="Discord 二维码"/></td>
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
