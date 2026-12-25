/**
 * 设置 › 子智能体档位卡（AgentProfilesPanel）与就绪清单 executor 行的 CLI 胶囊：
 * 启停只改该档位 enabled（其余覆盖原样保留）、检测文案、静态渲染（版本 / 未安装 / 实际模式 / npx 适配器 / 配置文件只读）、
 * 六语文案齐全且 en 无中文残留、清单行逐个列出各 CLI。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentProfilesView, anyWarmupRunning, detectText, warmupResultText, withProfileEnabled, withProfileMode } from '../src/components/settings/AgentProfilesPanel';
import { SetupRowView, shortAgentVersion } from '../src/components/setup/SetupChecklist';
import { deriveSetupSummary } from '../src/components/setup/setupModel';
import { getMessages } from '../src/i18n/messages';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import type { AgentCliStatus, HealthPrecheckItem } from '../src/types/api';

const CJK = /[぀-ヿ一-鿿]/;

function status(name: string, overrides: Partial<AgentCliStatus> = {}): AgentCliStatus {
  return {
    name,
    driver: name,
    label: name === 'claude' ? 'Claude Code' : name === 'codex' ? 'Codex' : name,
    enabled: false,
    builtin: true,
    isDefault: name === 'claude',
    binPath: name,
    mode: 'acp',
    modeExplicit: false,
    approvals: true,
    questions: 'mcp',
    modeSummary: 'summary',
    viaNpx: false,
    found: false,
    installHint: 'npm i -g x',
    ...overrides,
  };
}

const ROWS: AgentCliStatus[] = [
  status('claude', { enabled: true, mode: 'interactive', questions: 'native', found: true, version: '2.1.281 (Claude Code)', path: '/opt/homebrew/bin/claude' }),
  status('codex', { mode: 'acp', modeExplicit: true, viaNpx: true, found: true, version: '10.9.2' }),
  status('dsh', { found: false }),
  status('mytool', { builtin: false, enabled: true, mode: 'headless', approvals: false, questions: 'none', found: true }),
];

beforeEach(() => {
  useLocaleStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
});

describe('withProfileEnabled / detectText / shortAgentVersion', () => {
  it('只改目标档位的 enabled；其余档位与字段保留；非对象当空表', () => {
    const current = { codex: { mode: 'acp', env: { OPENAI_API_KEY: 'x' } }, claude: { enabled: true } };
    expect(withProfileEnabled(current, 'codex', true)).toEqual({ codex: { mode: 'acp', env: { OPENAI_API_KEY: 'x' }, enabled: true }, claude: { enabled: true } });
    expect(withProfileEnabled(undefined, 'grok', true)).toEqual({ grok: { enabled: true } });
    expect(withProfileEnabled([], 'grok', false)).toEqual({ grok: { enabled: false } });
  });

  it('检测文案：版本号截取、无版本、未安装', () => {
    const t = getMessages('zh-CN').settings.agents;
    expect(shortAgentVersion('2.1.281 (Claude Code)')).toBe('2.1.281');
    expect(shortAgentVersion('codex-cli 0.159.2')).toBe('0.159.2');
    expect(detectText(ROWS[0]!, t)).toBe('✓ 已安装 2.1.281');
    expect(detectText(ROWS[3]!, t)).toBe('✓ 已安装');
    expect(detectText(ROWS[2]!, t)).toBe('✗ 未安装');
  });
});

describe('AgentProfilesView 静态渲染', () => {
  const render = (locale: (typeof LOCALES)[number], fileLocked = false): string =>
    renderToStaticMarkup(
      <AgentProfilesView rows={ROWS} t={getMessages(locale).settings.agents} fileLocked={fileLocked} saving={false} refreshing={false} loadFailed={false} onToggle={() => undefined} onRefresh={() => undefined} />,
    );

  it('zh：每个档位一行，版本 / 未安装 / 实际模式 / 档位指定 / npx 适配器 / 默认与自定义标签', () => {
    const html = render('zh-CN');
    for (const row of ROWS) expect(html).toContain(`data-agent="${row.name}"`);
    expect(html).toContain('✓ 已安装 2.1.281');
    expect(html).toContain('✗ 未安装');
    expect(html).toContain('原生双向协议');
    expect(html).toContain('档位指定');
    expect(html).toContain(getMessages('zh-CN').settings.agents.viaNpx);
    expect(html).toContain('默认');
    expect(html).toContain('自定义');
    expect(html).toContain('可直接提问');
    expect(html).toContain('不能提问');
  });

  it('en：同结构、无中文残留', () => {
    const html = render('en').replace(/<[^>]+>/g, ' ');
    expect(html).toContain('Installed 2.1.281');
    expect(html).toContain('Native two-way protocol');
    expect(html).not.toMatch(CJK);
  });

  it('六语文案齐全（每种语言都渲染得出标题与五列）', () => {
    for (const locale of LOCALES) {
      const t = getMessages(locale).settings.agents;
      const html = render(locale);
      expect(html).toContain(t.title);
      for (const column of Object.values(t.columns)) expect(html).toContain(column);
    }
  });
});

const ADAPTER = { spec: '@agentclientprotocol/claude-agent-acp@0.85.0', version: '0.85.0', downloadMb: 130 } as const;
const ADAPTER_ROWS: AgentCliStatus[] = [
  status('claude', { enabled: true, viaNpx: true, found: true, nativeMode: 'interactive', installHint: '首次运行要经 npx 联网下载', adapter: { ...ADAPTER, cached: false } }),
  status('codex', {
    enabled: true,
    viaNpx: true,
    found: true,
    nativeMode: 'headless',
    adapter: { spec: '@agentclientprotocol/codex-acp@2.1.1', version: '2.1.1', downloadMb: 150, cached: true, warmup: { state: 'ok', startedAt: 1, finishedAt: 2, durationMs: 12_400, downloaded: true } },
  }),
  status('claude-native', { enabled: true, mode: 'interactive', modeExplicit: true, questions: 'native', nativeMode: 'interactive', found: true, version: '2.1.281 (Claude Code)', builtin: false }),
  status('grok', { enabled: true, found: true, version: '1.0.46' }),
];

describe('ACP 默认：适配器状态 / 预热 / 原生适配切换', () => {
  it('withProfileMode：原生适配写 mode；回到默认删掉 mode（删空的档位整条去掉）；其余档位与字段保留', () => {
    const current = { claude: { mode: 'interactive' }, codex: { enabled: true, mode: 'headless', model: 'gpt-5' }, grok: { enabled: true } };
    expect(withProfileMode(current, 'claude', undefined)).toEqual({ codex: { enabled: true, mode: 'headless', model: 'gpt-5' }, grok: { enabled: true } });
    expect(withProfileMode(current, 'codex', undefined)).toEqual({ claude: { mode: 'interactive' }, codex: { enabled: true, model: 'gpt-5' }, grok: { enabled: true } });
    expect(withProfileMode(current, 'grok', 'headless')).toEqual({ ...current, grok: { enabled: true, mode: 'headless' } });
    expect(withProfileMode(undefined, 'claude', 'interactive')).toEqual({ claude: { mode: 'interactive' } });
    expect(withProfileMode([], 'claude', undefined)).toEqual({});
  });

  it('检测文案 / 预热结果：已缓存 / 未缓存 / 下载进度 / 成功用时 / 失败原因 + 处理办法；轮询判定', () => {
    const t = getMessages('zh-CN').settings.agents;
    expect(detectText(ADAPTER_ROWS[0]!, t)).toBe('⚠ 适配器未缓存');
    expect(detectText(ADAPTER_ROWS[1]!, t)).toBe('✓ 适配器已缓存 2.1.1');
    const downloading = status('claude', { viaNpx: true, found: true, adapter: { ...ADAPTER, cached: false, warmup: { state: 'running', phase: 'downloading', percent: 45, bytes: 120 * 1024 * 1024, startedAt: 1 } } });
    expect(detectText(downloading, t)).toBe('正在下载 45%（已写入 120 MB）');
    expect(detectText({ ...downloading, adapter: { ...ADAPTER, cached: false, warmup: { state: 'running', phase: 'checking', startedAt: 1 } } }, t)).toBe('正在检查本机缓存…');
    expect(warmupResultText(ADAPTER_ROWS[1]!, t)).toEqual({ ok: true, text: '已下载并验证（用时 12 秒），以后启动不再联网' });
    const failed = status('claude', { viaNpx: true, found: true, adapter: { ...ADAPTER, cached: false, warmup: { state: 'failed', reason: 'network', startedAt: 1, detail: 'ECONNREFUSED' } } });
    expect(warmupResultText(failed, t)?.text).toBe('预热失败：连不上 npm 源（没联网、代理没配好或源不可达）。处理后再点「预热适配器」，或者把运行模式切回「原生适配」');
    expect(warmupResultText(ADAPTER_ROWS[0]!, t)).toBeUndefined();
    const local = status('claude', { viaNpx: true, found: true, adapter: { ...ADAPTER, cached: false, warmup: { state: 'failed', reason: 'local-launch', startedAt: 1 } } });
    expect(warmupResultText(local, t)?.text).toContain('本机');
    expect(anyWarmupRunning([downloading])).toBe(true);
    expect(anyWarmupRunning(ADAPTER_ROWS)).toBe(false);
    expect(anyWarmupRunning(undefined)).toBe(false);
  });

  const render = (locale: (typeof LOCALES)[number]): string =>
    renderToStaticMarkup(
      <AgentProfilesView
        rows={ADAPTER_ROWS}
        t={getMessages(locale).settings.agents}
        fileLocked={false}
        saving={false}
        refreshing={false}
        loadFailed={false}
        onToggle={() => undefined}
        onRefresh={() => undefined}
        onWarmup={() => undefined}
        onModeChange={() => undefined}
      />,
    );

  it('zh：适配器档位出「预热适配器 / 验证适配器」按钮与下载体积提示；有原生适配备选的档位出模式下拉（ACP（默认）/ 原生适配（备选））', () => {
    const html = render('zh-CN');
    expect(html).toContain('预热适配器');
    expect(html).toContain('验证适配器');
    expect(html).toContain('首次运行要联网下载约 130 MB');
    expect(html).toContain('data-adapter-state="cold"');
    expect(html).toContain('data-adapter-state="cached"');
    expect(html).toContain('data-warmup-result="ok"');
    expect(html).toContain('ACP（默认）');
    expect(html).toContain('原生适配（备选）');
    // 没有备选的 grok 仍是静态文案、没有下拉
    const grokRow = html.slice(html.indexOf('data-agent="grok"'));
    expect(grokRow).not.toContain('ant-select');
  });

  it('en 无中文残留；六语都渲染得出预热按钮与两个模式选项', () => {
    const en = render('en').replace(/<[^>]+>/g, ' ');
    expect(en).toContain('Warm up adapter');
    expect(en).toContain('ACP (default)');
    expect(en).not.toMatch(CJK);
    for (const locale of LOCALES) {
      const t = getMessages(locale).settings.agents;
      const html = render(locale);
      expect(html).toContain(t.warmup);
      expect(html).toContain(t.verify);
      expect(html).toContain(t.modeAcpDefault);
      expect(Object.keys(t.warmupReasons).sort()).toEqual(['cache-broken', 'disk', 'integrity', 'local-launch', 'network', 'node', 'not-found', 'npx-missing', 'permission', 'timeout', 'unknown']);
    }
  });

  it('就绪清单胶囊：适配器档位显示适配器版本，没缓存时追加「适配器未缓存」', () => {
    const items: HealthPrecheckItem[] = [{ key: 'executor', label: '子智能体', status: 'warn', detail: 'd', agents: ADAPTER_ROWS.slice(0, 2) }];
    const row = deriveSetupSummary(items, getMessages('zh-CN').setup).rows.find((candidate) => candidate.key === 'executor');
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SetupRowView row={row!} onNavigate={() => undefined} />
      </MemoryRouter>,
    ).replace(/<!-- -->/g, '');
    const t = getMessages(useLocaleStore.getInitialState().locale).settings.agents;
    expect(html).toContain(`✓ claude 0.85.0 · ${t.modes.acp} · ${t.adapterNotCached}`);
    expect(html).toContain(`✓ codex 2.1.1 · ${t.modes.acp}`);
    expect(html).toContain('data-adapter-cached="0"');
    expect(html).toContain('data-adapter-cached="1"');
  });
});

describe('就绪清单 executor 行：逐个列出各 CLI', () => {
  it('体检带 agents 明细时，行下方出 ✓/✗ 胶囊（版本 · 实际模式 / 未启用 / 未安装）', () => {
    const items: HealthPrecheckItem[] = [{ key: 'executor', label: '子智能体', status: 'ok', detail: 'd', agents: ROWS }];
    const summary = deriveSetupSummary(items, getMessages('zh-CN').setup);
    const row = summary.rows.find((candidate) => candidate.key === 'executor');
    expect(row?.agents).toHaveLength(4);
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SetupRowView row={row!} onNavigate={() => undefined} />
      </MemoryRouter>,
    ).replace(/<!-- -->/g, '');
    // 静态渲染（SSR）下 zustand 取初始快照：按初始语言的文案断言
    const t = getMessages(useLocaleStore.getInitialState().locale).settings.agents;
    expect(html).toContain(`✓ claude 2.1.281 · ${t.modes.interactive}`);
    expect(html).toContain(`✓ codex 10.9.2 · ${t.off}`);
    expect(html).toContain(`✗ dsh · ${t.notInstalled}`);
    expect(html).toContain(`✓ mytool · ${t.modes.headless}`);
  });
});
