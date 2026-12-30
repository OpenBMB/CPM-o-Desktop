/**
 * 开始页（pages/StartPage.tsx）首屏去杂：
 * - 首页不再渲染就绪清单卡（完整清单在设置 › 模型组顶部）；
 * - 必需项（语音模型 / 任务模型）没就绪：开始按钮下方一行「还不能开始：…未就绪」+「去设置」；全就绪 / 体检还没到时什么都不出；
 * - 「会话选项」面板默认收起：摘要行「本次会话：…」可见，通道胶囊 / 选项 / mode=… 请求小字都不在默认视图；展开态（store/startOptions）为真时才出现；
 *   01-02：没有「语音（必选）」伪开关（三个胶囊：文本 / 视频 / 工具调用）；权限标「全局」+ 悬停说明；mode=… · fc=… 带释义悬停；
 * - 外放回声：首页不再单独出一行提示（01-01 去重），只留「音频设备」按钮上的橙点（设备面板里的提示照旧）；
 * - 「后台还在跑」只在有任务时出现；「最近」会话不再出现（01-01：左侧栏就是完整列表），「上次聊到」照旧；
 * - 摘要行「本次会话：…」压成一行：不折行，放不下时摘要文字省略号截断；
 * - 分组下拉：用户建过分组才在摘要行出现（默认分组 + 自建分组），显示 store/newSessionGroup 记的分组；记的分组被删了显示默认分组；
 *   没建过分组不出控件。startConnectOptions / effectiveStartGroupId 的纯函数口径一并测。
 * - 前台是 GPT-Live（o5-adapter.dialect=gpt-live）：摘要写「语音（GPT-Live）」、勾了视频也不算进摘要 / 请求；选项面板视频胶囊置灰 + 提示。
 * blockingSetupRows 的纯函数口径一并测。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionGroupItem, SessionListItem, SystemAudioDevice, SystemAudioDevicesResult } from '@cpmo/protocol';

// 本仓前端测试没有 DOM：store 的 dev 调试口与外观 store 载入时就碰 window——先摆一个最小的 window；
// 这里要给持久化 store（startOptions / sessionPrefs）播种，setState 会写 localStorage，配一个内存版
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const bag = new Map<string, string>();
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1:46300', hostname: '127.0.0.1', search: '' },
    localStorage: {
      getItem: (key: string) => bag.get(key) ?? null,
      setItem: (key: string, value: string) => void bag.set(key, value),
      removeItem: (key: string) => void bag.delete(key),
    },
  };
});

import StartPage from '../src/pages/StartPage';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { useStartOptions } from '../src/store/startOptions';
import { useSessionPrefs } from '../src/store/sessionPrefs';
import { useNewSessionGroup } from '../src/store/newSessionGroup';
import { effectiveStartGroupId, startConnectOptions } from '../src/components/start/startSession';
import { DEFAULT_SESSION_GROUP_ID } from '../src/api/sessions';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { PRECHECK_QUERY_KEY } from '../src/hooks/useSetupChecklist';
import { SYSTEM_AUDIO_DEVICES_QUERY_KEY } from '../src/api/system';
import { blockingSetupRows, deriveSetupSummary } from '../src/components/setup/setupModel';
import type { HealthPrecheckItem, TaskSummary } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';
import { FAKE_ACCOUNT_WORDS, useFakeAccount } from './helpers/fakeAccount';

const zh = getMessages('zh-CN');

const ok = (key: string): HealthPrecheckItem => ({ key, label: key, status: 'ok', detail: 'ok' });
const ALL_OK: HealthPrecheckItem[] = ['o5-adapter', 'brain', 'asr', 'embedding', 'perception-kws', 'executor'].map(ok);
/** 必需项全就绪、推荐项缺两个（首页不该为推荐项出任何提示）。 */
const RECOMMENDED_MISSING: HealthPrecheckItem[] = [ok('o5-adapter'), ok('brain'), { key: 'asr', label: 'asr', status: 'fail', detail: 'x' }, { key: 'embedding', label: 'embedding', status: 'warn', detail: 'x' }];
const VOICE_MISSING: HealthPrecheckItem[] = [
  { key: 'o5-adapter', label: 'o5', status: 'fail', detail: '未配置', action: { label: '去配置', href: '/settings?ns=o5-adapter&field=backendWsUrl' } },
  ok('brain'),
];

const device = (partial: Partial<SystemAudioDevice> & { name: string }): SystemAudioDevice => ({
  transport: 'builtin',
  inputChannels: 0,
  outputChannels: 0,
  defaultInput: false,
  defaultOutput: false,
  headphones: false,
  speaker: false,
  ...partial,
});
/** 内置麦克风 + 内置扬声器（有回声风险）。 */
const MAC_BUILTIN: SystemAudioDevicesResult = {
  supported: true,
  platform: 'darwin',
  fetchedAt: 1,
  defaultInput: device({ name: 'MacBook Pro麦克风', inputChannels: 1, defaultInput: true }),
  defaultOutput: device({ name: 'MacBook Pro扬声器', outputChannels: 2, defaultOutput: true, speaker: true }),
  devices: [device({ name: 'MacBook Pro麦克风', inputChannels: 1, defaultInput: true }), device({ name: 'MacBook Pro扬声器', outputChannels: 2, defaultOutput: true, speaker: true })],
};

function session(sessionId: string, title: string): SessionListItem {
  const startedAt = Date.now() - 30 * 60_000;
  return { sessionId, inputMode: 'duplex', modelState: 'listen', toolCallCount: 0, firstReplyMs: 0, startedAt, endedAt: startedAt + 5 * 60_000, durationMs: 5 * 60_000, unitCount: 300, utteranceCount: 4, forkPath: 'root', status: 'closed', pinned: false, title, titleSource: 'auto-user', groupId: DEFAULT_SESSION_GROUP_ID, archived: false };
}

const group = (id: string, name: string): SessionGroupItem => ({ id, name, sortOrder: 0, createdAt: 1, updatedAt: 1 });

interface RenderOptions {
  memory?: { l1: unknown[]; l2: unknown[] };
  precheck?: HealthPrecheckItem[];
  /** o5-adapter.dialect（缺省不播种配置面 = 按 MiniCPM-o 5.5）。 */
  dialect?: string;
  system?: SystemAudioDevicesResult;
  sessions?: SessionListItem[];
  tasks?: TaskSummary[];
  /** 用户自建分组（undefined = 分组接口还没回来）。 */
  groups?: SessionGroupItem[];
}

function render({ precheck, dialect, system, sessions = [], tasks = [], groups, memory = { l1: [], l2: [] } }: RenderOptions = {}): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (dialect !== undefined) {
    client.setQueryData(['config', 'o5-adapter'], {
      namespace: 'o5-adapter',
      label: 'Voice',
      version: 1,
      fields: [{ key: 'dialect', kind: 'enum', value: dialect, defaultValue: 'semantic-v5', enumOptions: ['semantic-v5', 'semantic-v5', 'gpt-live'], uiHint: { label: 'dialect', tier: 'common' } }],
    });
  }
  if (precheck !== undefined) client.setQueryData(PRECHECK_QUERY_KEY, { items: precheck });
  if (system !== undefined) client.setQueryData(SYSTEM_AUDIO_DEVICES_QUERY_KEY, system);
  client.setQueryData(['memory'], memory);
  // 开始页已不列「最近」：仍预置旧口径的会话缓存，用来证明它们不会出现在首页
  client.setQueryData(['sessions', 10, 'exclude'], sessions);
  if (groups !== undefined) client.setQueryData(['session-groups'], groups);
  client.setQueryData(['tasks'], tasks);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <StartPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 去掉标签只留文字（断言文案时不受属性 / 包裹影响）。 */
const textOf = (html: string): string => html.replace(/<[^>]+>/g, '');

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null });
  seedStore(useStartOptions, { open: false });
  seedStore(useSessionPrefs, { text: true, video: false, fc: true, memoryNamespace: 'default', muteOnConnect: false, shareFullTextWithBackground: true });
  seedStore(useNewSessionGroup, { groupId: DEFAULT_SESSION_GROUP_ID });
});

describe('开始页：不再渲染就绪清单', () => {
  it('必需项没就绪也不出清单卡（只出一行提示）', () => {
    const html = render({ precheck: VOICE_MISSING });
    expect(html).not.toContain('cpm-setup-checklist');
    expect(html).not.toContain('cpm-setup-row');
    expect(textOf(html)).not.toContain(zh.setup.checklist.title);
  });

  it('全就绪时同样没有清单卡', () => {
    const html = render({ precheck: ALL_OK });
    expect(html).not.toContain('cpm-setup-checklist');
    expect(textOf(html)).not.toContain(zh.setup.checklist.title);
  });
});

describe('开始页：必需项阻塞时一行提示', () => {
  it('语音模型没就绪：一行「还不能开始：语音模型…未就绪」+「去设置」', () => {
    const html = render({ precheck: VOICE_MISSING });
    expect(html.match(/cpm-start-blocked/g)).toHaveLength(1);
    const text = textOf(html);
    expect(text).toContain(zh.setup.summary.blocked([zh.setup.essentials.o5Adapter.title]));
    expect(text).toContain(zh.common.goSettings);
  });

  it('全就绪 / 只缺推荐项 / 体检还没到：都不出', () => {
    expect(render({ precheck: ALL_OK })).not.toContain('cpm-start-blocked');
    expect(render({ precheck: RECOMMENDED_MISSING })).not.toContain('cpm-start-blocked');
    expect(render()).not.toContain('cpm-start-blocked');
  });
});

const BRAIN_MISSING: HealthPrecheckItem[] = [ok('o5-adapter'), { key: 'brain', label: 'brain', status: 'fail', detail: '缺 API Key', action: { label: '去填 Key', href: '/settings?ns=brain&field=apiKey' } }];
const BOTH_MISSING: HealthPrecheckItem[] = [VOICE_MISSING[0]!, BRAIN_MISSING[1]!];

describe('开始页 × 账户提供方的「还不能开始」挂点', () => {
  it('只缺提供方那一项：一行用它的话 +「它给的动作」（不再是「任务模型未就绪 · 去设置」）', () => {
    const restore = useFakeAccount();
    try {
      const html = render({ precheck: BRAIN_MISSING });
      expect(html.match(/cpm-start-blocked/g)).toHaveLength(1);
      expect(html).toContain('cpm-start-blocked is-account-key');
      const notice = textOf(/<div role="status" class="cpm-start-notice[^"]*"[\s\S]*?<\/div>/.exec(html)![0]);
      expect(notice).toContain(FAKE_ACCOUNT_WORDS.blocked);
      expect(notice).toContain(FAKE_ACCOUNT_WORDS.action);
      expect(notice).not.toContain(zh.common.goSettings);
      expect(textOf(html)).not.toContain(zh.setup.summary.blocked([zh.setup.essentials.brain.title]));
    } finally {
      restore();
    }
  });

  it('还缺别的必需项：用提供方那句，但行尾「去设置」照旧，并带上它的补充段', () => {
    const restore = useFakeAccount();
    try {
      const notice = textOf(/<div role="status" class="cpm-start-notice[^"]*"[\s\S]*?<\/div>/.exec(render({ precheck: BOTH_MISSING }))![0]);
      expect(notice).toContain(FAKE_ACCOUNT_WORDS.blocked);
      expect(notice).toContain(zh.common.goSettings);
      expect(notice).toContain(FAKE_ACCOUNT_WORDS.startExtra);
    } finally {
      restore();
    }
  });

  it('提供方不出这一句（或没装提供方，即公开发行的缺省形态）：照旧「任务模型未就绪 · 去设置」', () => {
    for (const restore of [useFakeAccount({ blockOn: null }), (() => undefined) as () => void]) {
      const html = render({ precheck: BRAIN_MISSING });
      expect(html).not.toContain('is-account-key');
      expect(textOf(html)).toContain(zh.setup.summary.blocked([zh.setup.essentials.brain.title]));
      expect(textOf(html)).toContain(zh.common.goSettings);
      expect(textOf(html)).not.toContain(FAKE_ACCOUNT_WORDS.blocked);
      restore();
    }
  });
});

describe('开始页：会话选项面板默认收起', () => {
  it('默认：摘要行「本次会话：…」+「会话选项」按钮可见；通道胶囊、选项、mode=… 都不在', () => {
    const html = render({ precheck: ALL_OK });
    const text = textOf(html);
    expect(text).toContain(zh.start.summary.thisSession(`文本 + 语音 · 工具调用 · ${zh.start.mic.sharedMemory} · ${zh.common.permissionTiers.tierSuffix(zh.common.permissionTiers.standard.label)}`));
    expect(html).toMatch(/aria-expanded="false"[^>]*aria-controls="cpm-start-options"/);
    expect(text).toContain(zh.start.summary.showOptions);
    expect(html).not.toContain('id="cpm-start-options"');
    expect(html).not.toContain('cpm-channel-toggle');
    expect(text).not.toContain('mode=audio');
    expect(text).not.toContain(zh.start.request.label);
    expect(text).not.toContain(zh.start.options.memorySpace);
    expect(text).not.toContain(zh.start.options.muteOnConnect);
  });

  it('展开（记住的展开态）：通道胶囊一行 + 记忆空间 / 权限 + 两个勾选 + mode=… 小字；没勾视频时没有「视频来源」', () => {
    seedStore(useStartOptions, { open: true });
    const html = render({ precheck: ALL_OK });
    const text = textOf(html);
    expect(html).toContain('id="cpm-start-options"');
    expect(html).toMatch(/aria-expanded="true"/);
    expect(text).toContain(zh.start.summary.hideOptions);
    // 01-02：语音是固定通道，不再画「语音（必选）」伪开关：只剩文本 / 视频 / 工具调用三个胶囊
    expect(html.match(/class="cpm-channel-toggle"/g)).toHaveLength(3);
    expect(html).not.toContain('anticon-audio');
    expect(text).not.toContain('必选');
    expect(text).toContain(zh.start.options.memorySpace);
    // 记忆接口回了 0 条：写「共同记忆 · 暂无」，不再是「0+ 条」
    expect(text).toContain(zh.start.options.sharedMemoryEmpty);
    expect(text).not.toContain('0+');
    expect(text).toContain(zh.start.options.permission);
    expect(text).toContain(zh.start.options.muteOnConnect);
    expect(text).toContain(zh.start.options.shareFullText);
    expect(text).toContain('mode=audio · fc=on');
    expect(text).not.toContain(zh.start.options.videoSource);
    // 01-02：权限标「全局」（悬停说明等于改 设置 › 权限）；mode=… · fc=… 可悬停 / 聚焦看释义
    expect(html).toMatch(/<span tabindex="0" class="cpm-start-global-tag"[^>]*>全局<\/span>/);
    expect(html).toMatch(/<span tabindex="0" class="cpm-start-request-value"[^>]*>mode=audio · fc=on<\/span>/);
  });

  it('01-02 的两句悬停说明六语都有：权限 = 改 设置 › 权限与安全（10-16 组名）、对所有会话与后台任务生效；mode / fc 的释义（Tooltip 内容静态渲染不出，直接核文案）', () => {
    expect(zh.start.options.permissionGlobalHint).toBe('改这里等于改 设置 › 权限与安全，对所有会话和后台任务都生效');
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ja', 'ko', 'ru'] as const) {
      const pack = getMessages(locale);
      expect(pack.start.options.permissionGlobalHint, locale).toContain(`${pack.shell.nav.settings} › ${pack.settings.sections.permission.label}`);
      expect(pack.start.request.tooltip, locale).toContain('mode');
      expect(pack.start.request.tooltip, locale).toContain('fc');
      expect(pack.start.request.tooltip, locale).toContain('function calling');
    }
  });

  it('展开且勾了视频：多出「视频来源」一行，请求小字变 mode=video', () => {
    seedStore(useStartOptions, { open: true });
    seedStore(useSessionPrefs, { video: true });
    const text = textOf(render({ precheck: ALL_OK }));
    expect(text).toContain(zh.start.options.videoSource);
    expect(text).toContain('mode=video · fc=on');
  });
});

describe('开始页：前台是 GPT-Live', () => {
  it('摘要里语音写成「语音（GPT-Live）」；MiniCPM-o 5.5 协议照旧只写「语音」', () => {
    const text = textOf(render({ precheck: ALL_OK, dialect: 'gpt-live' }));
    expect(text).toContain(zh.start.summary.thisSession(`文本 + ${zh.start.channels.voiceWith('GPT-Live')} · 工具调用 · ${zh.start.mic.sharedMemory} · ${zh.common.permissionTiers.tierSuffix(zh.common.permissionTiers.standard.label)}`));
    expect(zh.start.channels.voiceWith('GPT-Live')).toBe('语音（GPT-Live）');
    expect(textOf(render({ precheck: ALL_OK, dialect: 'semantic-v5' }))).not.toContain('GPT-Live');
  });

  it('勾了视频：摘要不算视频，选项面板视频胶囊置灰（未勾、disabled）+ 提示，没有「视频来源」，请求小字仍是 mode=audio', () => {
    seedStore(useStartOptions, { open: true });
    seedStore(useSessionPrefs, { video: true });
    const html = render({ precheck: ALL_OK, dialect: 'gpt-live' });
    const text = textOf(html);
    expect(text).toContain(zh.start.summary.thisSession(`文本 + ${zh.start.channels.voiceWith('GPT-Live')} · 工具调用 · ${zh.start.mic.sharedMemory} · ${zh.common.permissionTiers.tierSuffix(zh.common.permissionTiers.standard.label)}`));
    expect(html).toContain('cpm-channel-video-blocked');
    const blocked = html.slice(html.indexOf('cpm-channel-video-blocked'));
    expect(blocked).toMatch(/^[^>]*>\s*<button[^>]*aria-pressed="false"[^>]*disabled=""/);
    expect(html.match(/class="cpm-channel-toggle"/g)).toHaveLength(3);
    expect(text).not.toContain(zh.start.options.videoSource);
    expect(text).toContain('mode=audio · fc=on');
    // 偏好本身不改：切回 MiniCPM-o 5.5 视频照旧
    expect(useSessionPrefs.getState().video).toBe(true);
    const back = textOf(render({ precheck: ALL_OK, dialect: 'semantic-v5' }));
    expect(back).toContain(zh.start.options.videoSource);
    expect(back).toContain('mode=video · fc=on');
  });

  it('提示文案六语都有（Tooltip 内容静态渲染不出，直接核文案）', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ja', 'ko', 'ru'] as const) {
      const words = getMessages(locale).start.channels;
      expect(words.videoUnsupported, locale).toContain('GPT-Live');
      expect(words.toolCallsGptLive, locale).toContain('GPT-Live');
      expect(words.voiceWith('GPT-Live'), locale).toContain('GPT-Live');
    }
  });
});

describe('开始页：回声提示去重（01-01）', () => {
  it('内置麦克风 + 内置扬声器：首页不再单独出一行提示，「音频设备」按钮上的橙点照旧', () => {
    const html = render({ precheck: ALL_OK, system: MAC_BUILTIN });
    expect(html).not.toContain('cpm-echo-hint');
    expect(html).not.toContain('ant-alert');
    expect(textOf(html)).not.toContain(zh.audio.echo.choose);
    expect(html).toContain('ant-badge-dot');
  });

  it('没有回声风险（系统设备未知）：按钮上也没有橙点', () => {
    const html = render({ precheck: ALL_OK });
    expect(html).not.toContain('cpm-echo-hint');
    expect(html).not.toContain('ant-badge-dot');
  });
});

describe('开始页：摘要行压成一行（01-01）', () => {
  it('不折行；摘要文字可省略号截断，分组下拉与「会话选项」不缩', () => {
    const html = render({ precheck: ALL_OK, groups: [group('g1', '工作')] });
    expect(html).toMatch(/class="cpm-mic-summary" style="[^"]*flex-wrap:nowrap/);
    expect(html).toMatch(/class="cpm-start-summary-text" style="[^"]*min-width:0[^"]*text-overflow:ellipsis/);
    expect(html).toMatch(/cpm-start-options-toggle[^>]*style="flex:none/);
    expect(textOf(html)).toContain(zh.start.summary.thisSession(`文本 + 语音 · 工具调用 · ${zh.start.mic.sharedMemory} · ${zh.common.permissionTiers.tierSuffix(zh.common.permissionTiers.standard.label)}`));
  });
});

describe('开始页：下方只剩「后台还在跑」', () => {
  it('没任务没会话：整块不出（不再有「后台空闲。」「还没有会话。」占位卡）', () => {
    expect(render({ precheck: ALL_OK })).not.toContain('cpm-start-activity');
  });

  it('有会话：不再列「最近」（01-01：左侧栏就是完整列表），「上次聊到」那一句照旧', () => {
    const html = render({ precheck: ALL_OK, sessions: [session('s1', '订会议室'), session('s2', '查航班'), session('s3', '写周报')] });
    expect(html).not.toContain('cpm-start-recent');
    expect(html).not.toContain('cpm-start-activity');
    const text = textOf(html);
    for (const title of ['订会议室', '查航班', '写周报']) expect(text).not.toContain(title);
    expect(text).toContain(zh.start.brief.firstMeeting);
    expect(text).toContain(zh.start.brief.seeMemory);
  });

  it('「上次聊到」取最近一次任务收尾提炼；没有提炼时才回落旧版会话摘要', () => {
    const legacy = { kind: 'last_session_brief', key: 'brief', value: '旧的会话摘要', updatedAt: 1 };
    const distilled = { id: 'l2_1', taskId: 't1', kind: 'distilled', title: '任务提炼：订会议室', preview: '用户要订周五下午的会议室，已订好三楼。', createdAt: 2 };
    const fresh = textOf(render({ precheck: ALL_OK, memory: { l1: [legacy], l2: [{ ...distilled, kind: 'note', id: 'l2_0' }, distilled] } }));
    expect(fresh).toContain(zh.start.brief.lastTime('用户要订周五下午的会议室，已订好三楼。'));
    expect(fresh).not.toContain('旧的会话摘要');
    expect(textOf(render({ precheck: ALL_OK, memory: { l1: [legacy], l2: [] } }))).toContain(zh.start.brief.lastTime('旧的会话摘要'));
  });

  it('有进行中的后台任务：出「后台还在跑」', () => {
    const task: TaskSummary = { id: 't1', request: '订会议室', mode: 'default', status: 'running', rounds: 2, createdAt: Date.now() - 60_000, updatedAt: Date.now(), sessionId: 's1', pendingSends: 0, openPipes: 0 };
    const html = render({ precheck: ALL_OK, tasks: [task] });
    expect(html).toContain('cpm-start-activity');
    const text = textOf(html);
    expect(text).toContain(zh.start.running.title);
    expect(text).toContain('订会议室');
  });
});

describe('开始页：新会话的分组下拉', () => {
  it('没建过分组（空列表 / 接口还没回来）：摘要行不出分组下拉', () => {
    for (const groups of [[], undefined]) {
      const html = render({ precheck: ALL_OK, groups });
      expect(html).not.toContain('cpm-start-group');
      expect(html).not.toContain(zh.start.group.label);
    }
  });

  it('建过分组：摘要行出一个带文件夹图标的下拉，缺省显示「默认分组」，仍在「会话选项」按钮之前', () => {
    const html = render({ precheck: ALL_OK, groups: [group('g1', '工作'), group('g2', '生活')] });
    expect(html.match(/class="cpm-start-group"/g)).toHaveLength(1);
    expect(html).toContain('anticon-folder');
    expect(html).toContain(`aria-label="${zh.start.group.label}"`);
    const summary = html.slice(html.indexOf('class="cpm-mic-summary"'));
    expect(summary.indexOf('cpm-start-group')).toBeGreaterThan(-1);
    expect(summary.indexOf('cpm-start-group')).toBeLessThan(summary.indexOf('cpm-start-options-toggle'));
    expect(textOf(summary)).toContain(zh.start.group.defaultGroup);
  });

  it('侧栏分组上点了「新会话」（store 记着该分组）：下拉显示那个分组', () => {
    seedStore(useNewSessionGroup, { groupId: 'g2' });
    const text = textOf(render({ precheck: ALL_OK, groups: [group('g1', '工作'), group('g2', '生活')] }));
    expect(text).toContain('生活');
    expect(text).not.toContain(zh.start.group.defaultGroup);
  });

  it('记的分组已被删掉：显示默认分组', () => {
    seedStore(useNewSessionGroup, { groupId: 'gone' });
    const text = textOf(render({ precheck: ALL_OK, groups: [group('g1', '工作')] }));
    expect(text).toContain(zh.start.group.defaultGroup);
  });
});

describe('startConnectOptions / effectiveStartGroupId', () => {
  const prefs = { muteOnConnect: false, video: false, fc: true, shareFullTextWithBackground: true, memoryNamespace: 'default' };

  it('默认分组 + 共同记忆：都不带', () => {
    expect(startConnectOptions(prefs, DEFAULT_SESSION_GROUP_ID)).toEqual({ muteOnConnect: false, video: false, fc: true, shareFullTextWithBackground: true });
  });

  it('自建分组 / 独立记忆空间：各自带上', () => {
    expect(startConnectOptions({ ...prefs, memoryNamespace: 'work', video: true }, 'g1')).toEqual({ muteOnConnect: false, video: true, fc: true, shareFullTextWithBackground: true, memoryNamespace: 'work', groupId: 'g1' });
  });

  it('分组还在 / 默认分组 / 列表没取到：照记的；取到了却不在列表里：回默认分组', () => {
    const groups = [group('g1', '工作')];
    expect(effectiveStartGroupId('g1', groups)).toBe('g1');
    expect(effectiveStartGroupId(DEFAULT_SESSION_GROUP_ID, groups)).toBe(DEFAULT_SESSION_GROUP_ID);
    expect(effectiveStartGroupId('g9', undefined)).toBe('g9');
    expect(effectiveStartGroupId('g9', groups)).toBe(DEFAULT_SESSION_GROUP_ID);
    expect(effectiveStartGroupId('g9', [])).toBe(DEFAULT_SESSION_GROUP_ID);
  });
});

describe('blockingSetupRows', () => {
  it('只算体检已到、且没就绪的必需项，按清单顺序', () => {
    expect(blockingSetupRows(deriveSetupSummary(undefined, zh.setup))).toEqual([]);
    expect(blockingSetupRows(deriveSetupSummary(ALL_OK, zh.setup))).toEqual([]);
    expect(blockingSetupRows(deriveSetupSummary(RECOMMENDED_MISSING, zh.setup))).toEqual([]);
    const voice = blockingSetupRows(deriveSetupSummary(VOICE_MISSING, zh.setup));
    expect(voice.map((row) => row.key)).toEqual(['o5-adapter']);
    expect(voice[0]!.href).toBe('/settings?ns=o5-adapter&field=backendWsUrl');
    // 体检到了但没返回某个必需项（unknown）也算挡住
    expect(blockingSetupRows(deriveSetupSummary([ok('o5-adapter')], zh.setup)).map((row) => row.key)).toEqual(['brain']);
  });
});
