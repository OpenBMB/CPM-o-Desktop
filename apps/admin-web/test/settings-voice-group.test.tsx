/**
 * 设置 › 音色（10-18 用户：「音色不要放在端点里，你要不单独提供一个音色的一级菜单呢？」）：
 * - 左栏有「音色」一项（data-section="voice"，模型与端点之后，线性图标）；VoicePane 根节点 .cpm-voice-pane[data-pane="voice"]，
 *   里面是整个音色库区块（data-anchor="voices"、导入音频 / 录一段、跟随模型设置 / 预置 / 我的音色），区块不再重复标题；
 * - 搜索：o5-adapter.voice 一条的分组名 / 分区名记成「音色」，搜「音色」「声音」（分组关键词）「voice」「timbre」都命中，
 *   点了的深链落音色分组（voices 区块）；
 * - 二级「高级设置」与紧凑行不再出 voice 字段（只在音色分组里选），计数同口径；
 * - 入口：开始页「管理音色…」与对话页「音色设置」都打开 /settings?g=voice（经设置弹窗 store 解析到音色分组）；
 * - 六语：分组名 / 描述 / 搜索关键词 / 右侧说明栏文案；「设置 › 音色」的新位置说法。
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { SettingsNav } from '../src/components/settings/modal/SettingsNav';
import { VoicePane } from '../src/components/settings/modal/panes/VoicePane';
import { SETTINGS_SECTION_ICONS } from '../src/components/settings/modal/settingsIcons';
import { compactRowsOf } from '../src/components/settings/compact/compactModel';
import { rowHiddenFieldsOf } from '../src/components/settings/promptFields';
import { buildSearchIndex, searchSettings } from '../src/components/settings/search/searchModel';
import { buildSettingsSections, parseSettingsQuery, resolveSettingsTarget } from '../src/components/settings/settingsSections';
import { localizeDescriptors } from '../src/i18n/config';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useSettingsModal } from '../src/store/settingsModal';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { VOICES_QUERY_KEY, VOICE_SETTINGS_PATH } from '../src/utils/voiceLibrary';
import { seedStore } from './helpers/ssrStore';
import { PRESET_VOICES } from './helpers/voiceFixtures';

const zh = getMessages('zh-CN');
const en = getMessages('en');

function field(key: string, label: string, tier: ConfigFieldDescriptor['uiHint']['tier'], value: unknown = '', help?: string): ConfigFieldDescriptor {
  return { key, kind: typeof value === 'boolean' ? 'boolean' : 'string', defaultValue: value, value, uiHint: { label, tier, ...(help !== undefined ? { help } : {}) } };
}

const O5: ConfigNamespaceDescriptor = {
  namespace: 'o5-adapter',
  label: '语音模型（MiniCPM-o 5.5）',
  version: 1,
  fields: [
    field('backendWsUrl', '模型端点', 'common'),
    field('dialect', '协议', 'common', 'semantic-v5'),
    field('voice', '音色', 'common', '', '语音模型用哪个音色（只对 semantic-v5 生效）。会话开始时定下，中途改了从下一场会话生效。'),
    field('tlsInsecureSkipVerify', '跳过 TLS 证书校验', 'advanced', false),
  ],
};
const REGISTRY: ConfigNamespaceDescriptor[] = [O5, { namespace: 'brain', label: '任务模型', version: 1, fields: [field('maxRounds', '最大轮数', 'advanced')] }];

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('左栏与 VoicePane', () => {
  const sections = buildSettingsSections(REGISTRY, zh.settings);
  const voice = sections.find((section) => section.key === 'voice')!;

  it('左栏「音色」排在「模型与端点」之后，带线性图标', () => {
    const html = renderToStaticMarkup(<SettingsNav sections={sections} activeKey="voice" onSelect={() => undefined} />);
    const models = html.indexOf('data-section="models"');
    const at = html.indexOf('data-section="voice"');
    expect(at).toBeGreaterThan(models);
    expect(at).toBeLessThan(html.indexOf('data-section="conversation"'));
    expect(html.slice(at, html.indexOf('</button>', at))).toContain('音色');
    expect(renderToStaticMarkup(<>{SETTINGS_SECTION_ICONS.voice}</>)).toContain('anticon-sound');
  });

  it('VoicePane：根节点 .cpm-voice-pane[data-pane=voice]，整个音色库区块在里面、不重复标题', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['config', 'o5-adapter'], O5);
    client.setQueryData(VOICES_QUERY_KEY, PRESET_VOICES);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <VoicePane section={voice} sections={sections} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toMatch(/^<div class="cpm-voice-pane" data-pane="voice">/);
    expect(html).toContain('data-anchor="voices"');
    // semantic-v5 只用 ref_audio_lang 选中文 / 英文预置音色：不提供音频导入 / 录制，也没有跟随 / 我的音色分组
    expect(html).not.toContain('data-action="import-voice"');
    expect(html).not.toContain('data-action="record-voice"');
    expect(html).not.toContain('data-voice="follow"');
    expect([...html.matchAll(/data-kind="preset"/g)]).toHaveLength(2);
    expect(html).not.toContain('data-group="mine"');
    expect(html).not.toContain('cpm-model-section-title');
  });
});

describe('搜索', () => {
  const index = (locale: 'zh-CN' | 'en') => {
    const m = getMessages(locale);
    const registry = localizeDescriptors(REGISTRY, locale);
    return buildSearchIndex(registry, buildSettingsSections(registry, m.settings), m.settings);
  };
  const first = (locale: 'zh-CN' | 'en', query: string) => searchSettings(index(locale), query).items[0];

  it('o5-adapter.voice 一条的分组 / 分区名记成「音色」，落点 pane，深链落音色分组', () => {
    const item = index('zh-CN').find((candidate) => candidate.key === 'voice')!;
    expect(item).toMatchObject({ namespace: 'o5-adapter', sectionKey: 'voice', sectionLabel: '音色', paneLabel: '音色', where: 'pane', href: '/settings?ns=o5-adapter&field=voice' });
    const sections = buildSettingsSections(REGISTRY, zh.settings);
    expect(resolveSettingsTarget(parseSettingsQuery(item.href), sections)).toMatchObject({ section: { key: 'voice' }, anchor: 'voices' });
    // 同一面的其它字段照旧记在模型组
    expect(index('zh-CN').find((candidate) => candidate.key === 'backendWsUrl')).toMatchObject({ sectionKey: 'models' });
  });

  it('搜「音色」「声音」「嗓音」「voice」命中它（中文界面）；英文界面搜「voice」「timbre」命中', () => {
    for (const query of ['音色', '声音', '嗓音', 'voice']) expect(first('zh-CN', query), query).toMatchObject({ namespace: 'o5-adapter', key: 'voice' });
    for (const query of ['voice', 'timbre', 'Voice']) expect(first('en', query), query).toMatchObject({ namespace: 'o5-adapter', key: 'voice', sectionLabel: 'Voice' });
    // 「声音」只靠分组关键词命中，不是字段名
    expect(searchSettings(index('zh-CN'), '声音').items.map((item) => item.key)).toEqual(['voice']);
  });
});

describe('二级「高级设置」与紧凑行不再出 voice', () => {
  it('rowHiddenFieldsOf 含 voice；整面 / 常用档的行都没有它', () => {
    expect(rowHiddenFieldsOf('o5-adapter')).toContain('voice');
    const hidden = rowHiddenFieldsOf('o5-adapter');
    expect(compactRowsOf(O5, { tier: 'all', showLocked: true, hidden }).map((row) => row.field.key)).not.toContain('voice');
    expect(compactRowsOf(O5, { tier: 'common', hidden }).map((row) => row.field.key)).toEqual(['backendWsUrl', 'dialect']);
  });
});

describe('入口：开始页「管理音色…」/ 对话页「音色设置」', () => {
  it('都打开 /settings?g=voice，经设置弹窗 store 解析到音色分组', () => {
    expect(VOICE_SETTINGS_PATH).toBe('/settings?g=voice');
    useSettingsModal.getState().openSettings(VOICE_SETTINGS_PATH);
    const target = useSettingsModal.getState().target;
    expect(target).toEqual({ group: 'voice' });
    expect(resolveSettingsTarget(target!, buildSettingsSections(REGISTRY, zh.settings))?.section.key).toBe('voice');
    useSettingsModal.getState().closeSettings();
  });

  it('两个按钮的源码都用 VOICE_SETTINGS_PATH 打开设置（不再写模型组的字段深链）', () => {
    const src = path.resolve(__dirname, '../src');
    for (const file of ['components/start/StartVoiceSelect.tsx', 'components/chat/SessionVoiceNotice.tsx']) {
      const text = fs.readFileSync(path.join(src, file), 'utf8');
      // StartVoiceSelect 经 openVoiceManager 先收下拉再 open(VOICE_SETTINGS_PATH)
      expect(text, file).toMatch(/open(Settings)?\(VOICE_SETTINGS_PATH\)/);
      expect(text, file).not.toContain('VOICE_FIELD_SETTINGS_PATH');
    }
  });
});

describe('六语', () => {
  it('分组名 / 描述 / 搜索关键词 / 说明栏文案齐全；说明栏讲清只对 semantic-v5、下一场生效', () => {
    const labels: Record<string, string> = { 'zh-CN': '音色', en: 'Voice', fr: 'Voix', 'pt-BR': 'Voz', ru: 'Голос', ja: '音色', ko: '음색' };
    for (const locale of LOCALES) {
      const m = getMessages(locale);
      expect(m.settings.sections.voice.label, locale).toBe(labels[locale]);
      expect(m.settings.sections.voice.description.trim(), locale).not.toBe('');
      expect(m.settings.sections.voice.keywords.toLowerCase(), locale).toContain('voice');
      expect(m.voices.section.paneHelp, locale).toContain('semantic-v5');
      expect(m.voices.section.paneHelp, locale).toContain('GPT-Live');
    }
  });

  it('新位置说法：「设置 › 音色」/ Settings › Voice，不再提「模型与端点 › 音色」', () => {
    expect(zh.voices.start.globalHint).toBe('写的是全局设置，等于改 设置 › 音色');
    expect(en.voices.start.globalHint).toContain('Settings › Voice');
    expect(en.voices.session.replaced('A')).toContain('Settings › Voice.');
    for (const locale of LOCALES) {
      const m = getMessages(locale);
      const text = JSON.stringify({ hint: m.voices.start.globalHint, replaced: m.voices.session.replaced('A'), models: m.settings.sections.models.description });
      expect(text, locale).not.toMatch(/模型与端点 › 音色|Models & endpoints › Voices|Models › Voices|points de terminaison › Voix|конечные точки › Голоса|エンドポイント › ボイス|엔드포인트 › 음색/);
    }
    expect(localizeDescriptors([O5], 'en')[0]!.fields.find((item) => item.key === 'voice')!.uiHint.help).toContain('Settings › Voice.');
  });
});
