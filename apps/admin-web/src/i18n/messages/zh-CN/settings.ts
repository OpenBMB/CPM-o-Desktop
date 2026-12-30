/**
 * 「settings」面文案（zh-CN 基准）：设置页三栏、分组 / 模块短名 / 特殊面 / 观测页说明、右栏说明与就绪体检、
 * 快速开始 / 外观 / 桌宠 / 权限 / 语言 / 接口文档 / 提示词预览各面板、通用配置表单（ConfigForm）、单 namespace 配置面板与
 * 键名按 组件.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 *
 * 不在这里的：配置字段 / namespace 的标签与说明来自服务端注册表（i18n/config 覆盖层按语言替换）；
 * 体检项的 detail / action 文案是服务端按语言给的原文；「正常 / 待处理 / 未配置 / 未开启」在 common.status。
 */
export const settings = {
  /** 设置页外框（PageFrame 标题 / 说明）与空态。 */
  page: {
    title: '设置',
    description: '能在这里改的都不用碰配置文件；保存即生效，连接类的下次会话生效',
    /** 左栏分组导航的 aria-label。 */
    navLabel: '设置分组',
    /** 注册表加载失败时 LoadError 的主语。 */
    registry: '配置注册表',
  },
  /**
   * 设置主弹窗（components/settings/modal）：分组头之外的小标题、指引行与按钮。
   * 分组标签与一句描述在 sections.*；观测页标签在 diagPages；紧凑行与二级「高级设置」弹窗在 compact（文件末尾）。
   */
  modal: {
    /** 左栏底部版本号：`v0.2.11`。 */
    version: (version: string): string => `v${version}`,
    /** 左栏标题旁的快捷键提示（Cmd / Ctrl + , 打开设置）：`⌘ ,` / `Ctrl ,`；modifier = 主修饰键名（desktop/platform.primaryModifierLabel，按浏览器所在机器）。 */
    shortcut: (modifier: string): string => `${modifier} ,`,
    /** 外观组三块的小标题（界面风格 / 语言 / 桌宠）。 */
    appearance: { style: '界面风格', language: '语言', pet: '桌宠' },
    /** 开发者组（key diagnostics）：观测页链接列表、开发者选项（原「高级」分组并入此处）与构建信息；mcpMoved = MCP 组解释面板里的附注。 */
    diagnostics: {
      observeTitle: '观测页',
      observeIntro: '链路、时钟与消息流转的实时观测，各自是一整页；点击会离开设置打开它',
      developerTitle: '开发者选项',
      developerIntro: '不常改的配置面：调试开关、遥测、指标、分流、通信记录（wire 台账）、内置工具、评测桥与评测服务；没被别的分组认领的配置面（如 MCP 的预热与总开关）也都在这里',
      mcpMoved: 'MCP 服务与工具开关已移到「能力」页管理',
      /** 组顶指引行：就绪体检已并入就绪中心（参数 = 就绪中心的名字 readiness.title）+ 打开按钮。 */
      readinessGuide: (center: string): string => `就绪体检已并入「${center}」`,
      openReadiness: (center: string): string => `打开${center}`,
      /** 构建信息块（提交 / 构建时间 / Node / 渠道 / 平台，10-16 从关于页搬来）。 */
      buildTitle: '构建信息',
      buildIntro: '这个版本从哪个提交、什么时候构建，跑在哪个 Node、渠道与平台上；报问题时一并附上',
    },
    /** 关于组追加的「重新运行安装引导」。 */
    about: {
      rerunGuide: '重新运行安装引导',
      rerunGuideHint: '从头走一遍语音模型 / 任务模型 / 语音转写 / 偏好的引导；已有配置不会被清掉',
    },
    /** 数据与隐私组顶的指引行：记忆参数搬去了记忆页的设置抽屉（10-16 · 08-05）。 */
    data: {
      memoryGuide: '记忆参数在「记忆」页 › 设置',
      goMemory: '去记忆页',
    },
  },
  /**
   * 设置全局搜索（components/settings/search，10-13 用户「好多设置都找不到了」）：左栏顶部的搜索框 + 中栏结果列表。
   * 按当前语言搜所有配置面的字段（名称 / 说明 / 键名），点结果走现有深链 /settings?ns=&field=。
   */
  search: {
    placeholder: '搜索设置',
    /** 输入框的无障碍名（也是悬停提示）。 */
    label: '搜索所有设置：名称、说明或键名',
    /** 中栏标题：`搜索「tls」`。 */
    title: (query: string): string => `搜索「${query}」`,
    count: (n: number): string => `${n} 项`,
    /** 结果太多时只列前 shown 项。 */
    more: (shown: number, total: number): string => `只列出前 ${shown} 项（共 ${total} 项），多打几个字可缩小范围`,
    empty: '没找到，换个词试试（可以搜键名）',
    keys: '↑↓ 选择 · 回车跳转 · Esc 清空',
    /** 结果行尾的落点小字：在二级「高级设置」里 / 已挪到能力页。 */
    where: { advanced: '高级设置', capabilities: '能力页', page: (page: string): string => `在「${page}」页`, section: '分组' },
  },
  /** 左栏 11 个分组：label 进导航（带图标），description 是右侧解释面板的分组兜底说明。key 与 settingsSections.SETTINGS_SECTIONS 一致。 */
  sections: {
    models: { label: '模型与端点', description: '前台语音模型负责听与说，后台任务模型负责干活；各保存一条、点「使用」即可开始，新增或编辑在二级页完成；语音转写、记忆检索与任务分派判定在「更多模型能力」，会话预热、轮数与超时等其余参数在各分区标题行的「高级设置」里；音色单独在左栏「音色」' },
    voice: { label: '音色', description: '语音模型说话用哪种声音：选一个预置音色，或导入 / 录一段自己的；只对 semantic-v5 语音模型生效，改了从下一场会话开始', keywords: '音色 声音 嗓音 人声 参考音频 录音 voice timbre' },
    conversation: { label: '对话', description: '会话怎么接、换会话时记忆怎么延续；提示词在「系统提示词」，唤醒词与人脸检测在「自动化」页 › 设置，声纹锁在「权限与安全」' },
    prompts: { label: '系统提示词', description: '语音模型的任务提示词与委派纪律（分语种：中文 / English / 自定义语种）、任务模型的系统提示词，以及按语种拼出的提示词预览' },
    permission: { label: '权限与安全', description: '后台干活前要不要先问你（档位；高风险工具前缀与授权超时在「高级设置」里）、命令执行的允许清单与阻断规则、只听主人声音的声纹锁' },
    data: { label: '数据与隐私', description: '对话存档、录音与会话推送：哪些留下、留多久、推到哪；数据目录与配置文件在哪、导出配置。记忆参数在「记忆」页 › 设置' },
    appearance: { label: '外观', description: '界面风格与配色、液态玻璃透明度、显示语言' },
    pet: { label: '桌宠', description: '桌宠角色、显示与鼠标操作；只在桌面客户端（CPM-o Desktop.app）里显示' },
    browser: {
      label: '浏览器伴读',
      description: '在你自己的 Chrome 网页上，语音模型边讲边高亮、分步导览；后台还能读长文、翻译、替你操作网页。默认关：打开「启用浏览器伴读」，再按三步装好 Chrome 扩展；端口与令牌在标题行的「高级设置」里',
      keywords: '伴读 浏览器 网页 Chrome 扩展 插件 高亮 导览 讲解 翻译 reading companion browser extension',
    },
    diagnostics: { label: '开发者', description: '观测页入口、开发者选项与构建信息；就绪体检在就绪中心。日常不用进' },
    about: { label: '关于与更新', description: '版本与更新：检查并安装更新，可重新运行安装引导' },
  },
  /** 模块 tab 用的 namespace 短名（注册表标签过长处用短名；没列的用注册表 label）。 */
  /** 声纹锁「工作模式」下拉的选项显示名（值本身不变）。 */
  speakerLock: {
    mode: { off: '关闭', observe: '只观察（打分记日志，不拦截）', enforce: '拦截（非主人声音不进模型）' },
    /** 默认模型卡（设置 › 权限与安全 › 声纹锁，配置行上方；高级设置弹窗里同一块）。 */
    modelCard: {
      /** 头部：`3D-Speaker CAM++（中文 16k · 192 维 · 27MB）`。 */
      title: (label: string, dim: number, mb: number): string => `${label}（中文 16k · ${dim} 维 · ${mb}MB）`,
      state: { notDownloaded: '未下载', downloading: '下载中', downloadFailed: '下载失败', sizeMismatch: '文件不完整', engineFailed: '加载失败', ready: '已就绪' },
      downloadingPercent: (percent: number): string => `下载中 ${percent}%`,
      download: (mb: number): string => `下载（约 ${mb}MB）`,
      retry: '重试',
      redownload: '重新下载',
      remove: '删除',
      removeConfirm: '删除声纹模型？删除后声纹锁不再过滤，本次运行里也不会自动下回来（要用时再点下载）。',
      downloadStarted: '已开始下载声纹模型，下完自动生效',
      removed: '声纹模型已删除',
      loadFailed: '读取声纹锁状态失败',
      modelFile: '模型文件',
      autoDir: '模型目录留空 = 自动使用此路径',
      customDir: '自定义模型目录：模型文件需自己放，界面不下载、不删除；清空「模型目录」即改用自动目录',
      progress: (receivedMb: string, totalMb: string, speedMb: string, source: string): string =>
        `${receivedMb}/${totalMb}MB${speedMb !== '' ? ` · ${speedMb}MB/s` : ''}${source !== '' ? ` · ${source}` : ''}`,
      limited: '会话进行中，已限速',
      verifying: '下载完成，正在校验 SHA256…',
      failed: (error: string): string => `下载失败：${error}`,
      /**
       * 按失败大类（download.errorKind，见 @cpmo/protocol model-download.ts）给一句「这是什么、该怎么办」。
       * 原始报错另行展示；这里只说用户能动手的部分。manifest 一类要明说「不是你的网络」——
       * 内测反馈里用户为此反复换梯子（2026-12-18）。
       */
      failureHint: {
        unreachable: '连不上下载源（域名解析不了 / 连接被拒 / 下到一半断流）。多半是网络不通或被拦截：换个网络环境再点「重试」，已下载的部分会保留、接着下。',
        tls: 'HTTPS 证书校验没通过——通常是公司网络、安全软件或 VPN 在中间拦截了流量。先退出代理 / VPN 再重试，或联系 IT 信任其证书。',
        blocked: '下载源拒绝了这次请求（403 / 451）。常见于代理把出口换到境外后被源站按地区限制：关掉代理 / VPN 再点「重试」。',
        notFound: '下载源上没有这个文件（404）。多半是上游换了地址：请升级 CPM-o Desktop；已是最新版就把这条报错反馈给我们。',
        server: '下载源暂时不可用（服务端报错或限流）。过几分钟再点「重试」通常就好了。',
        disk: '磁盘空间不足，或模型目录写不进去。腾出空间、或在「模型目录」里换一个可写的位置后重试。',
        manifest: '每个下载源上的文件都和应用里登记的对不上——这是我们的问题，不是你的网络，重试和换代理都没用：请升级 CPM-o Desktop；已是最新版就把这条报错反馈给我们。',
        other: '下载失败。可按下面的原始报错排查，或直接点「重试」，已下载的部分会保留、接着下。',
      },
      sizeMismatch: (fileMb: string, totalMb: string): string => `盘上文件 ${fileMb}MB，应为 ${totalMb}MB（可能下载不完整），点「重新下载」修复`,
      engineFailed: (detail: string): string => `模型加载失败：${detail}`,
      /** 「当前效果」一句话里的模式短名。 */
      modeShort: { off: '关闭', observe: '只观察', enforce: '拦截' },
      effect: {
        disabled: '声纹锁已停用（插件开关关闭），模型不会加载',
        /** autoHint：模型缺失且会自动下载时补一句。 */
        off: (autoHint: boolean): string => `模式为「关闭」，模型不会加载${autoHint ? '；切到「只观察」或「拦截」时自动下载' : ''}`,
        active: (mode: string, enforce: boolean): string => `已生效：模式为「${mode}」，${enforce ? '非主人的声音不落库、不转写、不进模型' : '只打分记日志、不拦截'}`,
        pendingDownload: (mode: string, enforce: boolean): string => `模式为「${mode}」，模型下载中 → 下完自动生效，在此之前${enforce ? '不拦截' : '不打分'}`,
        notReady: (mode: string, enforce: boolean): string => `模式为「${mode}」，但模型未就绪 → 目前${enforce ? '不拦截' : '不打分'}`,
      },
    },
    /** 账号级声纹录入卡（默认模型卡下方；设置 › 权限与安全 › 声纹锁）。 */
    voiceprint: {
      /** 卡片标题。 */
      title: '我的声纹',
      /** 头部状态 Tag。 */
      enrolledTag: '已录入',
      notEnrolledTag: '未录入',
      staleTag: '已失效',
      /** 未录入时的说明。 */
      intro: '录一段自己的声音做主人声纹：所有新会话开场即以它为准，不用等会话里先说满几秒；拦截模式下只有匹配这段声纹的人说话才进模型。',
      /** 已录入摘要（秒数、录入时间）。 */
      enrolled: (sec: number, when: string): string => `已录入（约 ${sec} 秒 · 录于 ${when}）`,
      /** 维度与当前模型不符 → 失效，需重录。 */
      stale: '这段声纹与当前模型不匹配（维度不同），已失效，请重新录音',
      /** 开始 / 重新 / 停止录音。 */
      start: '开始录音',
      reRecord: '重新录音',
      stop: '停止',
      /** 录音中（已录秒数、目标秒数；录满自动停）。 */
      recording: (sec: string, target: number): string => `录音中 ${sec} / ${target} 秒，录满自动停`,
      /** 删除 + 确认。 */
      remove: '删除',
      removeConfirm: '删除已录入的声纹？删除后拦截模式会退回「会话里谁先说满谁是主人」的隐式判定。',
      /** 录音太短（最短秒数）。 */
      tooShort: (min: number): string => `录音太短，至少录 ${min} 秒再提交`,
      /** 模型未就绪时的提示（录音按钮禁用）。 */
      modelNotReady: '先在上方下载 / 修复声纹模型，再录入声纹',
      /** 打不开麦克风。 */
      /** 麦克风权限被拒时通知的标题。 */
      micDeniedTitle: '麦克风权限被拒绝',
      micFailed: (reason: string): string => `打不开麦克风：${reason}`,
      /** 成功 / 失败 toast。 */
      enrolledToast: '声纹已录入，新会话开场即以它为准',
      removedToast: '已删除录入的声纹',
      /** 读取录入状态失败（独立挂载时兜底；随模型卡挂载时由模型卡统一报）。 */
      loadFailed: '读取声纹录入状态失败',
    },
  },
  namespaces: {
    o5Adapter: '语音模型',
    brain: '任务模型',
    asr: '语音转写',
    search: 'Embedding 与检索',
    interaction: '会话接入',
    perception: '唤醒与人脸检测',
    speakerLock: '声纹锁',
    brainRouter: '委派路由器',
    brainTools: '任务模型工具',
    agentRunner: '子智能体',
    executor: '命令执行',
    mcp: 'MCP 服务',
    canvas: '交互画布',
    toolRegistry: '工具注册表',
    tools: '内置工具',
    memory: '记忆中心',
    recording: '对话录音',
    rotation: '会话切换与记忆',
    denoise: '输入降噪',
    /** wire 台账的人话短名（注册表 label 是「wire 台账」；术语留在括号里）。 */
    wireLedger: '通信记录（wire 台账）',
  },
  /** 特殊面（非纯 schema 配置面）的模块标签与模块级说明（右栏说明栏）。 */
  special: {
    setup: {
      label: '快速开始',
      description:
        '把最影响体验的几项配好就能开始：语音模型、任务模型是必需项；语音转写、Embedding、唤醒词、子智能体是推荐项，缺了对应能力降级。' +
        '清单每 30 秒复查一次，点任一行直达对应字段；安装引导可以随时重跑。',
    },
    permission: {
      label: '档位与策略',
      description:
        '后台干活前要不要先问你。授权在会话舱和对话右栏同时出现；语音模型会口播询问，你说「可以」等于点允许一次；60 秒不回应按拒绝。' +
        '高风险工具前缀与授权 / 提问超时在「权限档位」的「高级设置」里；命令允许清单、阻断模式与超时在下方「命令执行」。',
    },
    language: {
      label: '界面语言',
      description:
        '选择界面显示语言，或跟随系统语言（桌面客户端即操作系统的语言；系统语言不在支持列表时用英文）。' +
        '偏好只保存在这台设备的浏览器里，切换即生效；也可以在地址栏加 ?lang=<语言码> 预置。',
    },
    appearance: {
      label: '风格与配色',
      description:
        '液态玻璃（默认）：窗口、面板与按钮呈半透明玻璃质感——桌面端用系统原生材质（macOS 26+ Liquid Glass、更早的 macOS 毛玻璃、Windows Mica），' +
        '浏览器里由 CSS 绘制；观感更好，占用更多 GPU / 电量。关闭后回到标准界面，资源占用更低。9 套配色对两种风格都生效，切换风格或配色后界面会刷新。' +
        '液态玻璃的透明度可在「更实 ↔ 更通透」之间调，拖动即时生效、界面不刷新。' +
        '系统开启「减少透明度」时自动按标准显示；配置文件写了 appearance.theme、appearance.palette 或 appearance.transparency 时，对应项在这里只读。',
    },
    pet: {
      label: '角色与行为',
      description:
        '桌宠是桌面上透明、置顶的小角色（默认黑猫 Hijiki），只在桌面客户端（CPM-o Desktop.app）里显示。默认左键点它开始对话，它说话时再点一下打断，右键打开菜单，按住可以拖动；点按方式可以在「鼠标操作」里换。' +
        '桌宠上的对话和主面板是同一套会话：后台任务进行中会显示小标，授权与提问卡直接弹在桌宠上方；同一时刻只有一个语音会话，会话在主面板里时，点桌宠只会把主面板叫出来。' +
        '主面板可以隐藏、只留桌宠（桌宠菜单「隐藏主面板」；桌宠显示时关主窗口也只是隐藏），用桌宠菜单「显示主面板」恢复（macOS 上点 Dock 图标也行）；退出应用（macOS 上 ⌘Q）仍会连桌宠一起退出。' +
        '配置文件写了 pet 的哪一项，这里那一项只读。',
    },
  },
  /** 诊断分组的观测页标签与说明（key 与 settingsSections.DIAG_PAGES[*].text 一致）。 */
  diagPages: {
    topology: { label: '链路拓扑', description: '每个模块此刻在不在岗、走的哪个档；点节点看能力卡，演练模式可一键停用/启用模块。' },
    monitoring: { label: '监控', description: '音频时钟与后台任务链路的健康仪表：时钟稳不稳、慢在哪一段。' },
    interaction: { label: '前后台交互', description: 'unit 级时间轴 + 后台任务泳道：语音模型与任务模型怎么接力。' },
    trace: { label: '通信记录', description: '与语音模型之间的逐帧通信台账，排「说了没反应」类问题用。' },
    sessions: { label: '会话观测', description: '每个会话的状态短事实，点详情回放它经历了什么。' },
    executor: { label: '执行记录', description: '命令执行与子智能体的落盘审计（内部表 executor_runs），进行中的运行可终止。' },
    bus: { label: '消息总线', description: 'topic 级发布/订阅关系与吞吐计数；点节点徽标跳到拓扑图对应模块。' },
    apiDocs: {
      label: '接口文档',
      description:
        '管理面与对外 API 的接口说明（免鉴权自述文档，可直接发给调用方/AI）。管理面 /api/v1 默认只监听本机、免鉴权；' +
        '对外委派 API 走 Bearer key（「模型与端点 › 任务模型 › 对外 API 鉴权 Key」，未设=对外关闭）。/docs.md 与 /brain/llms.txt 是纯 Markdown，链接可直接转发。',
    },
  },
  /** 右栏「说明」卡。 */
  help: {
    title: '说明',
    noModuleDescription: '该模块没有整体说明。',
    noFieldDescription: '此项没有更多说明。',
    hoverHint: '把鼠标移到或点进任一配置项，这里会显示该项的说明。',
  },
  /** 右栏「就绪体检」卡。detail / action.label 是服务端原文，不在这里。 */
  precheck: {
    title: '就绪体检',
    cadence: '30 秒一次',
    refresh: '立即重新体检',
    running: '正在体检…',
    notAvailable: '体检接口未接入。',
    /** 行没带 action.label 时的兜底动作名。 */
    goHandle: '去处理',
    /** 体检项标签（key = 服务端 item.key；没列的用服务端 label）。 */
    labels: {
      sqlite: 'SQLite 数据库',
      'config-seed': '配置中心 seed',
      'o5-adapter': '语音模型（MiniCPM-o 5.5）',
      'o5-standalone': '独立文本通道（standalone）',
      brain: '任务模型（后台 Agent）',
      executor: '命令执行 · 子智能体',
      embedding: 'Embedding（记忆检索）',
      asr: '语音转写（ASR）',
      'speaker-lock': '声纹锁',
      'perception-kws': '唤醒词检测（KWS）',
      'perception-face': '人脸检测触发',
      calculate: '计算器（calculate）',
      'data-dir': 'data/ 目录',
      'prompt-freshness': '已存提示词',
    },
  },
  /** 设置 › 快速开始。 */
  setup: {
    checklistTitle: '就绪清单',
  },
  /** 设置 › 权限与安全 › 权限档位一行（档位名与说明在 common.permissionTiers）。 */
  permission: {
    title: '权限档位',
    subtitle: '后台干活前要不要先问你；保存即热生效',
    askFirst: '先问',
    askFirstItems: '对外发送（邮件 / Slack / 飞书）· 改写工作区外文件 · 清单外命令',
    justDo: '直接做',
    justDoItems: '联网读取 · 检索记忆',
  },
  /** 设置 › 语言面板（切换器与「跟随系统」字样在 common.language）。 */
  language: {
    /** 底部一句：`当前生效：简体中文（跟随系统）`。 */
    effective: (native: string): string => `当前生效：${native}`,
    effectiveAuto: (native: string): string => `当前生效：${native}（跟随系统）`,
  },
  /** 设置 › 外观面板（AppearancePanel）：界面风格两张卡（液态玻璃 / 标准）+ 配色网格。键与 core appearance 插件的取值一一对应。 */
  appearance: {
    styleTitle: '界面风格',
    /** 风格区说明：默认值与资源代价都要写明。 */
    styleIntro: '液态玻璃（默认）：观感更好，占用更多 GPU / 电量。关闭后回到标准界面，资源占用更低。',
    /** 风格卡片组的 aria-label。 */
    styleGroupLabel: '界面风格',
    glassTitle: '液态玻璃',
    glassHint: '观感更好，占用更多 GPU / 电量',
    standardTitle: '标准',
    standardHint: '关闭液态玻璃，资源占用更低',
    defaultBadge: '默认',
    /** 选中卡片对勾图标的 aria-label。 */
    selected: '已选中',
    /** 区标题右侧的状态字样。 */
    readonly: '由配置文件决定，这里只读',
    saving: '保存中…',
    reloading: '正在应用，界面即将刷新…',
    saveFailed: (reason: string): string => `外观保存失败：${reason}`,
    /** 写入后回读发现没生效（setTheme / setPalette 抛 AppearanceNotAppliedError）时的原因。 */
    notApplied: '设置没有生效，可能被配置文件锁定',
    /** 「当前效果」一行：标签 + 此刻实际效果。 */
    effectLabel: '当前效果',
    effectStandard: '标准界面',
    effectStandardReduced: '标准界面（系统开启了「减少透明度」）',
    effectNative: '系统原生材质',
    effectCssFallback: '页内 CSS 绘制（原生材质没有生效）',
    effectCss: '浏览器 CSS 绘制',
    effectCssRefraction: '浏览器 CSS 绘制 · 含边缘折射',
    /** 原生材质名（当前效果与本机能力共用；键对应壳报的 material）。 */
    materials: {
      liquidGlass: 'macOS 原生 Liquid Glass',
      vibrancy: 'macOS 原生毛玻璃',
      mica: 'Windows Mica',
      acrylic: 'Windows 亚克力',
    },
    /** 本机能上的原生材质：`本机支持 macOS 原生 Liquid Glass`。 */
    capability: (material: string): string => `本机支持 ${material}`,
    capabilityNone: '本机没有原生材质，玻璃由 CSS 绘制',
    /** 液态玻璃档下按钮的画法（壳报 nativeGlass：macOS 26+ 用系统原生 Liquid Glass 画按钮）。 */
    buttonsNative: '按钮：系统原生液态玻璃（macOS 26）',
    buttonsCss: '按钮：CSS 绘制',
    reducedTransparency: '系统开启了「减少透明度」，已按标准界面显示；关掉后自动切回液态玻璃',
    disabled: '「应用外观设置」已关闭，一律使用标准界面（配色照常生效）',
    reenable: '启用并切到液态玻璃',
    noteMaterial: '液态玻璃在桌面端用系统原生材质，浏览器里由 CSS 绘制',
    noteReduced: '系统开启「减少透明度」时自动按标准显示',
    /** 行形态：「应用外观设置」关着时那一行的名称与状态词。 */
    enabledTitle: '应用外观设置',
    enabledOff: '已关闭',
    /** 透明度区（液态玻璃档的滑杆；0＝最实，100＝最通透，默认 50）。 */
    transparencyTitle: '透明度',
    /** 滑杆两端。 */
    transparencyLess: '更实',
    transparencyMore: '更通透',
    transparencyReset: '恢复默认',
    /** 滑杆把手的 aria-label。 */
    transparencyAria: '透明度',
    /** 当前值：`73` / `50（默认）`。 */
    transparencyValue: (value: number, isDefault: boolean): string => (isDefault ? `${value}（默认）` : `${value}`),
    /** 一句话说明（窗口用系统原生材质时：桌面透出）。 */
    transparencyHintNative: '拖动即时生效：越通透，窗口后面的桌面透出得越多，壁纸花哨时文字也越难读。',
    /** 一句话说明（浏览器 / 窗口没有原生材质：页面后面没有桌面）。 */
    transparencyHintCss: '这里窗口后面没有桌面可透（浏览器里，或桌面端没用上原生材质时），只调卡片与面板的玻璃底；越通透，背景花哨时文字越难读。',
    transparencyStandard: '只在液态玻璃下可调；标准界面不透明。',
    transparencyReduced: '系统开启了「减少透明度」，这里的调节暂不生效。',
    paletteTitle: '配色',
    paletteIntro: '对液态玻璃和标准界面都生效；切换后界面会刷新',
    /** 配色卡片组的 aria-label。 */
    paletteGroupLabel: '配色方案',
    darkBadge: '暗色',
    gradientBadge: '渐变',
    /** 配色卡的 aria-label：`霓虹（暗色、渐变）`。 */
    paletteAria: (name: string, tags: readonly string[]): string => (tags.length === 0 ? name : `${name}（${tags.join('、')}）`),
    /** 9 套配色（键 = 方案 id，与 core APPEARANCE_PALETTE_IDS 一致）：名称 + 一句话说明。 */
    palettes: {
      ocean: { name: '海盐蓝', description: '系统蓝强调、冰蓝底带一点淡紫光，干净通透的 Apple 默认感' },
      terracotta: { name: '陶土', description: '暖陶土色强调、象牙白底，改版前的默认配色' },
      mint: { name: '薄荷', description: '青绿强调、薄荷与水蓝的环境光，清新透气' },
      violet: { name: '星云紫', description: '紫色强调、淡紫叠粉的环境光，柔和又有个性' },
      rose: { name: '樱花', description: '玫瑰粉强调、樱花粉与淡丁香的环境光，温柔' },
      graphite: { name: '石墨', description: '黑白灰单色、银色玻璃，强调色近黑，Apple Pro 式的专业克制' },
      aurora: { name: '极光', description: '蓝→紫→粉的极光渐变给主操作与选中态，环境光是克制的多色光斑' },
      cyber: { name: '霓虹', description: '深海军蓝底、霓虹青 + 电光蓝，暗色玻璃与极淡的网格' },
      nebula: { name: '深空', description: '深紫黑底、品红到靛蓝的渐变光，多彩与暗色的结合' },
    },
  },
  /**
   * 设置 › 桌宠面板（PetPanel；契约 docs/desktop-pet.md §9）：顶部提示 + 角色卡网格 + namespace pet 的通用表单（排除 role）。
   * 枚举取值与 core pet 插件（PET_PIN_MODES / PET_MOUSE_SCHEMES）一一对应；角色名 / 作者是角色包清单里的数据，不在这里。
   */
  pet: {
    /** 顶部提示：桌宠只在桌面客户端里显示。 */
    intro: '桌宠只在桌面客户端（CPM-o Desktop.app）里显示：透明、置顶的小角色停在屏幕右下角，点一下就开始对话。',
    /** 「在浏览器预览」：新窗口打开 /pet（桌面客户端里交给系统浏览器）。 */
    preview: '在浏览器预览',
    previewHint: '预览页不透明，右键弹的是页内菜单，适合先看看角色和交互。',
    /** 已开启但暂时隐藏（pet.pinMode=hidden）时的状态提示与一键显示；关着时只有「显示桌宠」开关，不出状态行。 */
    stateHidden: '桌宠暂时隐藏中',
    show: '显示桌宠',
    showFailed: (reason: string): string => `没能显示桌宠：${reason}`,
    /** 角色区。 */
    roleTitle: '角色',
    roleIntro: '点选即保存，桌宠会换成所选角色。可选的角色来自角色包清单，灵动圆球由程序绘制；想加别的角色可以自备角色包，做法见桌宠文档。',
    /** 角色卡片组的 aria-label。 */
    roleGroupLabel: '桌宠角色',
    /** 渲染器标签（键 = 角色包清单的 renderer；清单没写时按 live2d）。 */
    renderers: {
      live2d: 'Live2D',
      orb: '灵动圆球',
    },
    /** 作者一行：`作者：Live2D Inc.`。 */
    author: (name: string): string => `作者：${name}`,
    defaultBadge: '默认',
    saving: '保存中…',
    saveFailed: (reason: string): string => `角色保存失败：${reason}`,
    rolesFailed: (reason: string): string => `角色清单读取失败：${reason}`,
    rolesRetry: '重新读取',
    /** 配置里的角色不在可用清单里（手改 / 旧版本留下 / 角色包被停用）：运行时回落默认角色，不剔除。 */
    unknownRole: (id: string): string => `配置里的角色「${id}」不在可用角色里，桌宠会按默认角色显示`,
    /** 枚举选项显示名（键 = 取值）。 */
    options: {
      pinMode: {
        always_on_top: '始终置顶',
        desktop: '普通层级（可被其他窗口盖住）',
        hidden: '暂时隐藏',
      },
      mouseScheme: {
        left_start_right_menu: '左键开始，右键菜单',
        left_start_right_stop: '左键开始，右键结束',
        left_toggle_right_menu: '左键开始 / 结束，右键菜单',
      },
      mode: {
        duplex: '语音对话',
        cua: '指令操作（不出声）',
      },
    },
    /** 页脚「在浏览器预览」行右侧按钮。 */
    previewOpen: '打开',
    /** 角色行解释面板的 meta 标签。 */
    meta: { renderer: '渲染器', author: '作者', license: '许可', version: '版本' },
  },
  /** 观测页 › 接口文档（设置 › 开发者 › 观测页的一行）。 */
  apiDocs: {
    title: '接口说明文档',
    adminApi: '管理面接口（新窗口）',
    brainApi: '对外委派 API（Brain）',
    notAvailable: '文档接口未接入（admin-server 版本过旧）。',
  },
  /** 设置 › 系统提示词 › 提示词预览（按选中的语种拼出下一次会话实际下发的内容）。 */
  promptPreview: {
    notAvailable: '提示词预览接口未接入',
    needsNewer: '需要新版 core 与 admin-server。',
    title: '系统提示词预览',
    finalPrompt: '最终拼装提示词',
    segments: (n: number): string => `System Segments（${n}）`,
    variables: (n: number): string => `可替换变量（${n}）`,
    /** `按「English」（en-US）拼装`。 */
    language: (label: string, locale: string): string => `按「${label}」（${locale}）拼装`,
    /** 服务端没回解析出的语种（老服务端）。 */
    languageUnknown: '服务端没给出语种（旧版服务端按浏览器语言拼装）',
    toolDescriptions: (n: number): string => `实际下发的工具描述（${n}）`,
  },
  /**
   * 设置 › 系统提示词（PromptsPane，10-14 用户「系统提示词单独给一个设置」「需要提供不同语种的，先给中英文两种，其他的可以自己添加
   * 自定义语种的提示词，然后默认按照当前 harness 设置」）。
   */
  prompts: {
    languageTitle: '语种',
    languageIntro: '新会话默认按界面语言选语种（中文界面 → 中文，英文界面 → English，其它语言命中自定义语种就用它，否则 English）；开始页「会话选项」里可以改。',
    /** 语种切换里内置项的悬停提示。 */
    builtinHint: '内置语种',
    customHint: (tag: string, base: string): string => `自定义语种 ${tag} · 固定段沿用 ${base}`,
    addLanguage: '添加语种',
    voiceTitle: (label: string): string => `语音模型提示词 · ${label}`,
    voiceIntro: '选中语种的两段：任务提示词与委派纪律。委派协议、工具路由与工具描述这些固定段随语种自动切换（自定义语种沿用它的固定段基准），不在这里改。',
    taskPrompt: '语音模型任务提示词',
    taskPromptHelp: '前台语音模型 init 的任务段（system segments 之后注入），支持 {{变量}}；变更下次会话生效。留空 = 沿用固定段基准语种的任务提示词。',
    delegationContract: '委派纪律',
    delegationContractHelp: '追加在任务提示词之后的委派纪律（垫场换说法 / 结果回来前不报数字 / 不连发 / 收到【忽略】静默）；变更下次会话生效。留空 = 沿用固定段基准语种的委派纪律。',
    /** 自定义语种留空项的状态标记：`沿用 English 默认`。 */
    inherited: (base: string): string => `沿用 ${base} 默认`,
    customized: '已自定义',
    edit: '编辑',
    clear: '清空',
    clearHint: '清空后沿用固定段基准语种的这段内容',
    editTitle: (field: string, language: string): string => `编辑「${field}」· ${language}`,
    editPlaceholder: (base: string): string => `留空 = 沿用 ${base} 默认`,
    labelField: '显示名',
    labelHelp: '语种切换与开始页下拉里显示的名字（建议用该语言自己的写法，如 日本語）。',
    tagField: '语言标签',
    tagHelp: '发给会话的 locale（BCP 47），创建后不能改；要换就删掉重加。',
    baseField: '固定段基准',
    baseHelp: '委派协议、工具路由与工具描述用哪种内置语言；任务提示词 / 委派纪律留空时也沿用它的那份。',
    remove: '删除语种',
    removeHelp: '删除这个自定义语种；已在开始页选了它的新会话改为跟随界面语言。',
    removeConfirm: (label: string): string => `删除语种「${label}」？已在开始页选了它的新会话会改为跟随界面语言。`,
    removeOk: '删除',
    /** 语音模型提示词块里「工具路由」子块标题与说明。 */
    toolsTitle: '工具路由',
    toolsIntro: '前台工具路由指令：标题行 + 逐工具一句 + 扩展工具句；工具开关在「能力」页，提示词在此修改。',
    /** 评测档位提示词块标题与说明。 */
    profilesTitle: '评测档位提示词',
    profilesIntro: '屏蔽后台（frontend-only）或仅双工（duplex-only）档位时追加的任务提示词；日常不用改。',
    /** 后台提示词（brain + brain-router）块标题与说明（取代原 brainTitle / brainIntro）。 */
    brainFullTitle: '后台提示词（各语种共用）',
    brainFullIntro: '后台任务模型的系统提示词 + 编排协议 + 委派协议 + 子任务提示词，以及委派路由器的判定提示词；各语种共用，回复语言由会话语种决定。',
    /** 保留：现有测试依然用这些旧键。 */
    brainTitle: '任务模型提示词',
    brainIntro: '后台任务模型的系统提示词，各语种共用；回复用哪种语言由会话语种决定（服务端在任务正文末尾注明回复语言）。',
    brainShared: '各语种共用',
    /** 每段名称旁的「什么时候拼进去」说明（condition → 短句；tool 为工具路由逐行传入工具名）。 */
    segmentCondition: (condition: string, tool?: string): string => {
      const map: Record<string, string> = {
        'o5-full': 'MiniCPM-o 5.5 日常会话',
        always: '始终',
        full: '日常档位',
        delegate: '启用 delegate_task',
        'delegate-query': 'delegate_task + 进度查询开关',
        'web-search': '启用 web_search',
        'show-card': '启用 show_card',
        tool: tool !== undefined ? `启用 ${tool}` : '启用了任一前台工具',
        'dynamic-tools': '热注册 / 委派投影扩展工具',
        'frontend-only': 'frontend-only 档位',
        'duplex-only': 'duplex-only 档位',
        'backend-off-show-card': '屏蔽后台档位 + show_card',
      };
      return map[condition] ?? condition;
    },
    /** 运行时现拼的「会话运行时上下文」占位行说明。 */
    runtimeContextPlaceholder: '会话运行时上下文（运行时注入，不可编辑）',
    /** 工具路由在语音模型提示词里的位置占位（实际内容见下方「工具路由」块，只列本次启用的工具）。 */
    toolRoutingPlaceholder: '工具路由（见下方「工具路由」，只拼本次启用的工具）',
    /** 运行时现拼的「会话切换记忆段」占位行说明。 */
    runtimeRotationPlaceholder: '会话切换记忆段（运行时注入，不可编辑）',
    /** 自定义语种块底部说明：其余各段沿用 base。 */
    customLangOtherSegmentsNote: (base: string): string =>
      `其余各段（委派协议、工具路由、搜索纪律等）沿用「${base}」内置语种。`,
    previewTitle: '提示词预览',
    previewIntro: '按上面选中的语种，拼出下一次会话实际下发的提示词、工具描述与变量；改完提示词点刷新即可看到新结果。',
    /** 添加语种弹窗。 */
    dialog: {
      title: '添加语种',
      tag: '语言标签',
      tagPlaceholder: '如 ja-JP',
      tagExtra: 'BCP 47 语言标签：2–3 位字母的主语言 + 可选子标签，如 ja、ja-JP、zh-Hant-TW',
      label: '显示名',
      labelPlaceholder: '如 日本語（留空 = 用语言标签）',
      base: '固定段基准',
      copyFrom: '初始内容',
      copyNone: '留空（沿用基准语种）',
      copyFromLanguage: (label: string): string => `复制「${label}」当前的提示词`,
      ok: '添加',
      issues: {
        format: '格式不对：2–3 位字母的主语言 + 可选子标签，如 ja、ja-JP、zh-Hant-TW',
        builtin: '这是内置语种（中文 / English），不用添加',
        duplicate: '这个语种已经添加过了',
      },
    },
  },
  /** 通用配置表单（ConfigForm）。 */
  configForm: {
    advanced: (n: number): string => `高级设置（${n}）`,
    locked: '锁定项（只读）',
    readonly: '只读',
    /** 由配置文件提供的字段旁的标签。 */
    fileTag: '配置文件',
    /** sourceFile 缺失时的文件名兜底。 */
    configFile: '配置文件',
    /** 「配置文件」标签 tooltip：`由 ~/.cpm-harness/config.json 提供；配置文件优先于设置页，改文件后重启生效`。 */
    fileProvidedHint: (file: string): string => `由 ${file} 提供；配置文件优先于设置页，改文件后重启生效`,
    /** 多字段被配置文件锁定时的整句（引号与分隔符由各语言自定）：`「会话链路模式」「端点」由 a.json、b.json 提供；…`。 */
    fileLockHint: (labels: readonly string[], files: readonly string[]): string =>
      `${labels.map((label) => `「${label}」`).join('')}由 ${files.join('、')} 提供；配置文件优先于设置页，改文件后重启生效`,
    /** 列举分隔符（字段名并列）。 */
    listSeparator: '、',
    /** 只读展示的已设置密钥：`已设置（sk-****）`。 */
    secretSet: (masked: string): string => `已设置（${masked}）`,
    secretPlaceholderSet: (masked: string): string => `已设置（${masked}），输入以更换，清空后保存则回退环境变量`,
    secretPlaceholderUnset: '未设置（将回退环境变量）',
    invalidJson: 'JSON 格式非法',
    tagsPlaceholder: '回车添加一段',
    /** 右栏说明里附加的两行。 */
    lockReason: (reason: string): string => `锁定原因：${reason}`,
  },
  /** 能力页 › 子智能体：档位卡（内置六个 CLI + 自定义档位；本机检测 / 实际运行模式 / 提问审批能力 / 启用开关）。 */
  agents: {
    title: '子智能体档位',
    subtitle: '后台经 run_agent 把重活派给这些命令行智能体；只有启用的档位会出现在任务模型的可选项里',
    refresh: '重新检测',
    columns: { profile: '档位', detect: '本机检测', mode: '运行模式', ability: '提问 / 审批', enabled: '启用' },
    found: (version: string): string => `已安装 ${version}`,
    foundNoVersion: '已安装',
    notInstalled: '未安装',
    off: '未启用',
    modes: { interactive: '原生双向协议', acp: 'ACP', headless: '无头单轮' },
    modeExplicit: '档位指定',
    approvalsYes: '审批逐项问你',
    approvalsNo: '审批按策略降级',
    questions: { native: '可直接提问', mcp: '经 ask_user 提问', none: '不能提问' },
    viaNpx: '经钉版本适配器运行（首次联网下载，之后用本机缓存）',
    adapterCached: (version: string): string => `适配器已缓存 ${version}`,
    adapterNotCached: '适配器未缓存',
    adapterNotCachedHint: (mb: number): string => `首次运行要联网下载约 ${mb} MB`,
    warmup: '预热适配器',
    verify: '验证适配器',
    warmupPhases: {
      checking: '正在检查本机缓存…',
      downloading: (percent: number, mb: number): string => `正在下载 ${percent}%（已写入 ${mb} MB）`,
      verifying: '正在握手验证…',
    },
    warmupOk: (seconds: number): string => `已下载并验证（用时 ${seconds} 秒），以后启动不再联网`,
    warmupOkCached: '已在本机缓存，可以离线启动',
    warmupFailed: '预热失败',
    warmupReasons: {
      network: '连不上 npm 源（没联网、代理没配好或源不可达）',
      timeout: '下载超时（网太慢或 npm 源连不上）',
      'not-found': '当前 npm 源上找不到这个版本（镜像可能还没同步）',
      permission: '没有权限写 npm 缓存目录（通常是 ~/.npm）',
      disk: '磁盘空间不够',
      integrity: '下载的文件校验没通过',
      node: 'Node.js 版本太旧（需要 22 或更新）',
      'npx-missing': '找不到 npx（请安装 Node.js 22 或更新版本）',
      'local-launch': '本机找不到启动所需的命令，请检查程序路径和安装情况',
      'cache-broken': '本机缓存的适配器起不来（可能损坏）',
      unknown: '适配器没能启动',
    },
    warmupAction: '处理后再点「预热适配器」，或者把运行模式切回「原生适配」',
    warmupDone: (name: string): string => `${name} 的适配器已就绪`,
    warmupStartFailed: '没能开始预热',
    modeAcpDefault: 'ACP（默认）',
    modeNative: '原生适配（备选）',
    modeSaved: (name: string, native: boolean): string => `${name} 已切到${native ? '原生适配' : 'ACP（默认）'}`,
    defaultTag: '默认',
    customTag: '自定义',
    saved: (name: string, on: boolean): string => `${name} 已${on ? '启用' : '停用'}`,
    saveFailed: '保存失败',
    loadFailed: '读取子智能体档位失败',
    fileLocked: '档位覆盖由配置文件提供，这里只读',
    hint: 'claude / codex 的运行模式可以直接在上面切换：ACP（默认）或原生适配（备选）。改模型、权限策略或自定义模型端点：在下方「档位覆盖」里按名只写要改的字段，例如 {"codex":{"model":"gpt-5"}}。',
  },
  /** 单 namespace 配置面板（卡片头 / 配置文件提示 / 连通检测 / 历史抽屉）。 */
  /** 设置 › 模型与端点（ModelListPane：已配置列表两个分区 + 更多模型能力；ModelEntryEditor：就地二级新增 / 编辑）。 */
  modelsPanel: {
    localO55: {
      title: '本地 MiniCPM-o 5.5 · Q4_K_M',
      deploy: '一键部署并使用',
      stop: '停止',
      use: '使用',
      idle: '未运行',
      checking: '检查模型',
      building: '编译引擎',
      packing: '转换权重',
      verifying: '校验权重',
      loading: '加载模型',
      ready: '已就绪',
      stopping: '正在停止',
      error: '部署失败',
      source: '权重来源',
      auto: '自动选择',
      local: '仅本地',
      downloading: '下载权重',
      localHint: '使用本地 GGUF，不下载权重。',
      hubHint: '首次下载约 23 GiB，含转换建议留出 50 GiB。自动模式先尝试 ModelScope，失败后切换到 Hugging Face。',
      hint: '建议 32 GB 统一内存。首次部署需要 uv 和 Xcode 命令行工具。',
      locked: '端点列表已锁定，请检查配置文件。',
      activated: '已切换到本地 MiniCPM-o 5.5，下次会话生效',
    },
    /** 一级：已配置列表（条目行 = 状态点 + 名称 + 摘要 + 「使用中」/「使用」「编辑」）。 */
    list: {
      add: '添加模型',
      use: '使用',
      edit: '编辑',
      check: '测试连通性',
      checking: '测试中…',
      /** 行内测试连通性的结果：通 → `连通 · 120ms`；不通 → `不通：原因`（不写库，只用条目里的值去连）。 */
      checkOk: (ms: number): string => `连通 · ${ms}ms`,
      checkFailed: (reason: string): string => `不通：${reason}`,
      delete: '删除',
      /** 行内删除的确认气泡（使用中的条目换一句说明）与结果。 */
      deleteTitle: (label: string): string => `删除「${label}」？`,
      deleteDetail: '只从列表里移除，不影响正在运行的配置',
      deleteActiveDetail: '它正在使用中：删除后运行配置保持不变，之后换用别的模型即可',
      deleted: (label: string): string => `已删除「${label}」`,
      deleteFailed: (reason: string): string => `删除失败：${reason}`,
      /** 条目多时卡片只列前几条（使用中 + 最近用过的），其余折叠。 */
      showAll: (n: number): string => `显示全部 ${n} 条`,
      showLess: '收起',
      /** 原始列表里认不出的条目：原样保留，不显示也不会被写掉。 */
      unreadable: (n: number): string => `另有 ${n} 条保存的配置无法识别，已原样保留（不显示，也不会被删掉）`,
      /** 写回时格式不兼容、只能丢掉的旧条目数（警告 toast）。 */
      dropped: (n: number): string => `有 ${n} 条格式不兼容的旧配置无法保留，已从列表移除`,
      inUse: '使用中',
      /** 首次迁移自动生成的条目名；旧核心上的虚拟行也叫这个。 */
      currentConfig: '当前配置',
      notConfigured: '未配置',
      empty: '还没有保存的模型',
      /** 空列表的引导（按分区）。 */
      emptyHint: {
        voice: '添加一条 MiniCPM-o 5.5、GPT-Live 等实时语音端点，保存在本机，随时切换',
        brain: '添加一个 OpenAI 兼容或 Anthropic 端点，填好 Key 就能接手后台任务',
      },
      unsupported: '当前版本不支持保存多个配置；下面这一行就是正在运行的配置',
      fileLocked: '列表由配置文件提供，在此只读',
      /** 「使用」成功 toast：`已切换到「DeepSeek」`。 */
      activated: (label: string): string => `已切换到「${label}」`,
      activateFailed: (reason: string): string => `切换失败：${reason}`,
      helpActive: '正在使用这条配置，状态来自就绪体检 / 会话链路；右侧按钮可编辑、测试连通性或删除',
      helpInactive: '点这一行（或「使用」）把它写进运行配置，下次连接生效；条目没存密钥时保留现值',
      helpVirtual: '旧核心没有保存列表的键：这一行直接显示运行键当前值，「编辑」打开完整配置面',
      /** 右侧解释面板里的小条目标签。 */
      meta: { endpoint: '端点', model: '模型名', voice: '音色', provider: '服务商', dialect: '协议', recipe: '配方', secret: '凭据', note: '备注', created: '创建', updated: '更新', status: '状态', tls: 'TLS 证书', standalone: '独立文本通道' },
      secretSaved: '已保存',
      secretNone: '未保存（使用时沿用运行键现值）',
    },
    /** 二级：就地编辑器（中栏整体切换，顶部「‹ 模型与端点 › 新增 / 编辑 · 名称」）。 */
    editor: {
      back: '模型与端点',
      newVoice: '新增前台语音模型',
      newBrain: '新增后台任务模型',
      /** `编辑 · DeepSeek`。 */
      editTitle: (label: string): string => `编辑 · ${label}`,
      fallbackVoice:
        '选服务商、填名称与 WS 地址即可保存（本发行带预设时，可在顶部「从预设填入」一次带全）；「保存」只进列表，「保存并使用」同时写入运行键。条目正在使用时可「记下当前配方」，以后「使用」它会一并恢复',
      fallbackBrain: '选服务商自动填端点与默认模型名、补 API Key 即可保存；「保存」只进列表，「保存并使用」同时写入运行键',
      fields: {
        label: '名称',
        labelHelp: '只用于列表显示，随意起，如「本机 MiniCPM-o」「云端 GPT」',
        wsUrl: 'WS 地址',
        token: 'Token',
        tokenHelp: '后端鉴权 Token，明文存本地单机库（导出配置时脱敏）；留空则「使用」时不改运行键里已有的 Token',
        dialect: '协议',
        dialectHelp:
          '网关通信协议：semantic-v5（默认；ref_audio_lang 选中文或英文音色，不传本机 WAV）/ gpt-live / moss-live / gemini-live / qwen-omni-realtime，须与部署侧一致',
        refAudioLang: '参考音频语言',
        refAudioLangHelp: 'semantic-v5 用 URL 参数选中文或英文音色，不上传本机参考音频',
        refAudioLangOptions: { zh: '中文', en: '英文' },
        recipe: '配方',
        recipeHelp:
          'Checkpoint Profile 默认跟随部署：开始会话时不带 profile，部署按它启动时注册的那份走，换端点不用手填。只有条目里钉了 profile（如早先从「当前配置」导入的）才会发给部署，且必须与部署一致、否则会话被拒——点「改为跟随部署」去掉即可。' +
          '壳文本、unit 策略、解码策略是快照：存了的「使用」时一并写回，没存的沿用当前值。' +
          '条目正在使用时点「记下当前配方」把当前运行的这几项记进条目，「清除配方」回到沿用当前值',
        note: '备注',
        noteHelp: '可选，只给自己看',
        provider: '服务商',
        providerHelp: '选预设自动填端点与默认模型名，只需补 API Key；「自定义」填完整基地址。手改过的端点 / 模型名不会被预设覆盖',
        endpoint: '端点',
        endpointHelp: '基地址。模型名非 claude-* 时走 OpenAI 兼容 /chat/completions，claude-* 时自动改走 Anthropic /v1/messages',
        model: '模型名',
        modelHelp: '请求 body 里的 model 字段；可从预设列表选，也可自己输入',
        apiKey: 'API Key',
        apiKeyHelp: '明文存本地单机库（导出配置时脱敏）；留空则「使用」时不改运行键里已有的 Key',
        protocol: '协议',
        tls: '跳过 TLS 证书校验',
        tlsHelp:
          '自签证书 / 内网 CA 的 wss 部署选「跳过」，公网端点选「不跳过」；「沿用当前设置」= 「使用」时不改这个开关（老条目默认）。' +
          '跟着这条端点存，「使用」时写进运行键，「测试连接」也按这里测。仅限本地实验；也可改用系统 CA：启动时配 NODE_EXTRA_CA_CERTS',
        standalone: '独立文本通道（standalone）',
        standaloneHelp:
          '允许 CPM-o Desktop 经 input.standalone 直接向语音模型送文字 / 事件：键入文字、后台提问口播、主动进度与后台通知。默认开（semantic-v5 工具调用开着的会话 / GPT-Live / Gemini Live / Qwen-Omni Realtime）；' +
          '「沿用当前设置」= 「使用」时不改这个开关（老条目默认）。跟着这条端点存，「使用」时写进运行键',
      },
      placeholder: { label: '给这条配置起个名字', wsUrl: 'wss://host:port/v1/realtime', endpoint: 'https://api.example.com/v1', model: '输入或选择模型名', note: '可选' },
      /** 已保存密钥的输入框占位：`已保存（sk-***abc），输入以更换`。 */
      secretSaved: (masked: string): string => `已保存（${masked}），输入以更换`,
      secretUnset: '未设置',
      clearSecret: '清除',
      error: { required: '必填', wsScheme: '须以 ws:// 或 wss:// 开头' },
      /** Checkpoint Profile 没钉：会话不带 profile，部署按自己注册的走。 */
      profileFollow: 'Profile 跟随部署',
      /** 条目钉了 profile：`Profile 固定为 o5_job…`。 */
      profilePinned: (id: string): string => `Profile 固定为 ${id}`,
      unpinProfile: '改为跟随部署',
      /** 条目快照的壳文本（o5-adapter.systemSegments）：[] → 无壳；N 段 → `壳文本 1 段`。 */
      segmentsNone: '无壳',
      segments: (n: number): string => `壳文本 ${n} 段`,
      /** 条目快照的 unit 策略（o5-adapter.unitPolicy）：{} → 跟随部署；N 项 → `unit 策略 6 项`。 */
      unitPolicyFollow: 'unit 策略跟随部署',
      unitPolicyCustom: (n: number): string => `unit 策略 ${n} 项`,
      /** 条目快照的解码策略（semantic-v5）：`解码 constrained_decoding`。 */
      decoding: (policy: string): string => `解码 ${policy}`,
      /** 要算的配方项一项都没存（配方摘要末尾）。 */
      recipeNotSaved: '配方未记录（使用时沿用当前值）',
      /** 配方行的两个动作：条目使用中时把运行键里的配方记进草稿 / 去掉条目里的配方。 */
      snapshotRecipe: '记下当前配方',
      recipeSnapshotted: '已记下当前运行的配方，点「保存」后生效',
      clearRecipe: '清除配方',
      /** 「跳过 TLS 证书校验」行的三态（savedModels.TLS_CHOICES）：沿用当前 = 不存，「使用」时不改这个开关。 */
      tlsOptions: { inherit: '沿用当前设置', skip: '跳过（自签证书）', verify: '不跳过（校验证书）' },
      /** 「独立文本通道」行的三态（savedModels.STANDALONE_CHOICES）。 */
      standaloneOptions: { inherit: '沿用当前设置', on: '开启', off: '关闭' },
      /** 测试连接失败且原因是证书问题时，结果旁的一键按钮。 */
      tlsRecheck: '跳过 TLS 证书校验并重测',
      save: '保存',
      saveAndUse: '保存并使用',
      delete: '删除',
      deleteConfirm: '删除这条配置？不影响运行键里正在使用的值。',
      saved: (label: string): string => `已保存「${label}」`,
      deleted: '已删除',
    },
    /** 行状态灯（来源：就绪体检 / 测试连接 / 会话链路）。 */
    status: {
      checking: '检查中',
      ready: '已就绪',
      missing: '缺配置',
      pending: '待处理',
      off: '未开启',
      connected: '已连接',
      connecting: '连接中',
      linkFailed: '连不上',
      checkOk: (ms: number): string => `连通 · ${ms}ms`,
      checkFailed: '连接失败',
    },
    voice: {
      title: '前台语音模型',
      /** 卡片标题下的一句说明。 */
      description: '负责听和说。自定义的语音模型端点保存在本机，点一条即可使用',
      /** 服务商显示名（键 = voiceProviders.ts 的 id）。 */
      providers: { omni: 'MiniCPM-o（Omni / MiniCPM-o 5.5）', 'gpt-live': 'OpenAI GPT-Live', 'moss-live': 'MOSS Live', 'gemini-live': 'Gemini Live', 'qwen-omni-realtime': 'Qwen-Omni Realtime' },
      providerHelp: 'MiniCPM-o（Omni / MiniCPM-o 5.5）：双工实时语音模型，经 FC duplex 网关接入，填部署暴露的 WS 地址；协议与配方只对它生效。OpenAI GPT-Live（gpt-live-1）：OpenAI 的实时语音模型，Bearer 鉴权，官方端点或兼容网关均可；会话按分钟计费，不支持视频，查资料 / 执行操作照常交给后台。MOSS Live：MOSS 官方实时语音，默认 wss://api.mosi.cn/v1/realtime，Bearer 鉴权，协议固定。Gemini Live：Google 的实时语音模型，默认模型 models/gemini-4-live、默认音色 Zephyr，x-goog-api-key 鉴权，支持工具调用，不支持视频。Qwen-Omni Realtime：通义千问的实时语音模型，默认模型 qwen3.8-omni-flash-realtime、默认音色 Tina，Bearer 鉴权，支持工具调用，不支持视频',
      /** WS 地址行的说明（按服务商）。 */
      wsUrlHelp: {
        omni: 'MiniCPM-o 5.5 backend WebSocket 地址，须以 ws:// 或 wss:// 开头。部署端口会漂，连不通先确认部署存活再核对端口。MiniCPM-o 5.5 部署形如 wss://<主机>:<端口>/e/<端点>/v1/realtime（协议选 semantic-v5；自签证书把下方「跳过 TLS 证书校验」选成「跳过」）',
        'gpt-live': 'GPT-Live 会话 WebSocket 地址：官方 wss://api.openai.com/v1/live/sessions，或兼容网关的同路径地址（如 wss://<你的网关>/v1/live/sessions）',
        'moss-live': 'MOSS Live 的 ruiyu 直连 WebSocket 地址：wss://ruiyumaas.com/v1/realtime。model 查询参数默认 moss-live-1.0，地址里已经写了 model= 时以地址为准',
        'gemini-live': 'Gemini Live 的官方 WebSocket 地址：wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent。模型名写进 setup.model（下方「模型名」，默认 models/gemini-4-live），音色默认 Zephyr',
        'qwen-omni-realtime': 'Qwen-Omni Realtime 的 DashScope WebSocket 地址：wss://dashscope.aliyuncs.com/api-ws/v1/realtime；自建 / 兼容网关填同协议（路径以 /api-ws/v1/realtime 结尾）的地址。模型名拼进地址的 ?model= 参数（下方「模型名」，默认 qwen3.8-omni-flash-realtime），音色默认 Tina',
      },
      recipe: '配方',
      /** GPT-Live 条目的编辑器字段与提示（服务商行尾一句、Token / 模型名 / 音色的说明）。 */
      gptLive: {
        providerNote: '按会话分钟计费 · 不支持视频',
        tokenHelp: '网关或 OpenAI 的 API Key（按 Bearer 发送），明文存本地单机库（导出配置时脱敏）；留空则「使用」时不改运行键里已有的 Token',
        modelHelp: 'session.start 里的 model，默认 gpt-live-1；网关另有型号时可自填',
        voice: '音色',
        voiceHelp: 'AI 说话用的音色（session.start 的 audio.output.voice），默认 marin；可从常见值里选，也可填网关支持的其它音色。会话中途改不了，下次会话生效',
        voicePlaceholder: '输入或选择音色',
      },
      /** Gemini Live / Qwen-Omni Realtime 条目的编辑器字段说明（模型名 / 音色 / Token）。 */
      geminiLive: {
        tokenHelp: 'Google Gemini 的 API Key，经请求头 x-goog-api-key 发送（也可用环境变量 GEMINI_API_KEY / GOOGLE_API_KEY），明文存本地单机库（导出配置时脱敏）；留空则「使用」时不改运行键里已有的 Token',
        modelHelp: 'o5-adapter.providerModel，写进 setup.model，默认 models/gemini-4-live；不带 models/ 前缀时会自动补上',
        voiceHelp: 'o5-adapter.providerVoice，默认 Zephyr；可自填模型支持的其他音色，改动下次连接生效',
      },
      qwenOmni: {
        tokenHelp: 'DashScope 的 API Key，按 Bearer 发送（也可用环境变量 DASHSCOPE_API_KEY），明文存本地单机库（导出配置时脱敏）；留空则「使用」时不改运行键里已有的 Token',
        modelHelp: 'o5-adapter.providerModel，拼进连接地址的 ?model= 参数（地址里已写 model= 时以地址为准），默认 qwen3.8-omni-flash-realtime',
        voiceHelp: 'o5-adapter.providerVoice，默认 Tina；可自填模型支持的其他音色，改动下次连接生效',
      },
    },
    /**
     * 一键配置（纯函数在 models/voicePresets.ts）：前台分区标题行 / 空列表提示里的入口、编辑器顶部「从预设填入」、同地址已存在时的提示。
     * 这里只放**与具体预设无关**的几句；每条预设自己的显示名 / 入口按钮文案 / 解释面板说明由预设自带
     * （ext/voice-presets 的 VoicePreset.words，六语），所以「本发行带不带某条预设」不是这份文案包的结构差异。
     */
    presets: {
      fill: '从预设填入',
      /** 同地址的条目已在列表里（入口的确认气泡标题 / 编辑器提示行）。 */
      exists: (label: string): string => `列表里已有同地址的「${label}」`,
      existsDetail: '直接使用它就行，不再重复添加；它没存的端点设置与配方会按预设补上',
      useExisting: '直接使用',
      /** 空列表提示里入口前的连接词：「还没有保存的配置… · 或者 〈某条预设的入口〉」。 */
      or: '或者',
    },
    brain: {
      title: '后台任务模型',
      description: '负责查资料、执行操作等后台任务。自定义的模型端点保存在本机，点一条即可使用',
      provider: '服务商',
      protocol: { openai: 'OpenAI 兼容', anthropic: 'Anthropic Messages' },
      protocolHint: '按模型名判定：claude-* 走 Anthropic Messages，其余走 OpenAI 兼容 /chat/completions',
      noKeyHint: '该端点一般不需要鉴权；当前版本仍要求 API Key 非空，填任意值即可',
      /** 服务商预设名（键 = brainProviders.ts 的 id）。 */
      providers: {
        custom: 'OpenAI 兼容（自定义）',
        anthropic: 'Anthropic',
        openai: 'OpenAI',
        dashscope: '阿里云百炼',
        deepseek: 'DeepSeek',
        zhipu: '智谱 GLM',
        moonshot: 'Moonshot Kimi',
        ollama: 'Ollama（本机）',
      },
    },
    /** 折叠区四行按用途命名（用途在前、术语在括号里）：语音转文字 / 记忆语义检索 / 任务分派判定 / 编程智能体。 */
    more: {
      title: (n: number): string => `更多模型能力（${n}）`,
      configure: '配置',
      manage: '管理',
      asr: { title: '语音转文字（ASR）', why: '把你说的话转成文字进记录与检索；默认本机 SenseVoice，开箱即用' },
      /** 说明按 search.embeddingProvider 分口径：local（默认）本机算、不用 Key；remote 走外部端点，才需要 Key。degraded 是未就绪时追加的后缀。 */
      embedding: {
        title: '记忆语义检索（Embedding）',
        local: { why: '记忆按语义召回、会话记录可搜；本机计算，不用 Key', degraded: '模型未下载时只走关键词全文匹配' },
        remote: { why: '记忆按语义召回、会话记录可搜；只需一把 Key', degraded: '未填 Key 时按 FTS-only 降级' },
      },
      router: {
        title: '任务分派判定（委派路由）',
        why: '判断一句话是新需求、追加还是取消；默认跟随任务模型',
        follow: '跟随任务模型（默认）',
        custom: (model: string): string => `已单独指定：${model}`,
      },
      agents: { title: '编程智能体（子智能体 CLI）', why: '后台把重活派给 claude / codex 等命令行智能体；档位在「能力」页管理', none: '体检未返回子智能体信息', available: (names: string): string => `${names} 可用`, disabled: (names: string): string => `${names} 未启用`, missing: (names: string): string => `${names} 未安装` },
    },
  },
  /** 配置面顶部「已移到能力页」提示（隐藏字段 / 子智能体档位卡）。 */
  capabilityNotice: {
    fieldMoved: (label: string): string => `「${label}」现在在「能力」页管理`,
    agentsMoved: '子智能体档位（本机检测 / 运行模式 / 启用）在「能力」页管理；这里只留档位覆盖的原始 JSON 与并发上限',
    goCapabilities: '去能力页',
  },
  /** 「已移到某页」提示（页内家 namespace 的深链 / 搜索结果；page = 功能页名，即侧栏入口名 shell.nav.*）。 */
  pageHome: {
    moved: (label: string, page: string): string => `「${label}」现在在「${page}」页管理`,
    go: (page: string): string => `去${page}页`,
  },
  namespacePanel: {
    loadFailed: (namespace: string): string => `配置加载失败：${namespace}`,
    changeHistory: (label: string): string => `${label} · 变更历史`,
    columns: {
      version: '版本',
      field: '字段',
      value: '新值',
      time: '时间',
    },
    fileAlert: (n: number): string => `本组有 ${n} 项来自配置文件，在此只读`,
    fileAlertBefore: '配置文件优先于设置页；要改这些项请编辑',
    fileAlertAfter: '后重启应用。',
    connected: (ms: number): string => `连通（${ms}ms）`,
    notConnected: '不通',
    checkFailed: '检测请求失败',
  },
  /** 紧凑配置行（控件在前 · 一行说明 · 改完即存）与二级「高级设置」弹窗（components/settings/compact）。 */
  compact: {
    /** 「高级设置（12）›」文本按钮：N = 点开后二级弹窗里会显示的字段数。 */
    advanced: (n: number): string => `高级设置（${n}）`,
    /** 二级弹窗标题后缀：「任务模型 · 高级设置」。 */
    advancedTitle: '高级设置',
    searchPlaceholder: '搜索设置项（名称 / 说明 / 键名）',
    noFields: '没有匹配的设置项',
    /** 行尾闪现 1.5s。 */
    saved: '已保存',
    /** 密钥未设置时的占位 / 只读文本。 */
    unset: '未设置',
    clear: '清除',
    clearConfirm: '清除已保存的密钥？清除后回退到环境变量。',
    editJson: '编辑 JSON',
    /** 超过 80 字或含换行的字符串（系统提示词一类）不用单行输入框，走多行编辑弹窗。 */
    editText: '编辑文本',
    /** JSON 编辑器标题：「编辑「unit 策略」」。 */
    jsonTitle: (label: string): string => `编辑「${label}」`,
    /** 右侧解释面板里配置字段的 meta 行标签：键 / 默认值 / 来源 / 档位。 */
    meta: { key: '键', defaultValue: '默认值', source: '来源', tier: '档位' },
    /** 取值来源（配置文件 > 设置页 > 默认）。 */
    source: { file: '配置文件', db: '设置页', default: '默认' },
    /** 字段档位。 */
    tier: { common: '常用', advanced: '高级', locked: '锁定' },
    /**
     * 插件级「启用」开关（core 自动补的 enabled 只有通用标签）：行名补上组名；危险开关与授权确认关闭前确认（后果在确认框里，不进行内）。
     * bare / danger 是识别用的通用标签，须与 config 覆盖层里该语言的通用标签一致（有单测对照）。
     */
    enabledSwitch: {
      bare: '启用',
      danger: '启用（危险）',
      named: (name: string): string => `启用${/^[A-Za-z0-9]/.test(name) ? ' ' : ''}${name}`,
      namedDanger: (name: string): string => `启用${/^[A-Za-z0-9]/.test(name) ? ' ' : ''}${name}（危险）`,
      offTitle: (name: string): string => `确定关闭「${name}」？`,
      offOk: '仍要关闭',
      offFallback: '关闭后相关链路立即断供，随时可以在这里重新打开。',
      permission: {
        label: '启用授权确认',
        offTitle: '关闭授权确认？',
        offDescription: (handsOff: string): string => `关闭后所有工具都不再询问、直接执行，等同「${handsOff}」档。随时可以在这里重新打开。`,
      },
    },
  },
};
