/**
 * 设置 › 桌宠面板（components/settings/PetPanel.tsx；契约 docs/desktop-pet.md §9；10-10 起是行形态）：
 * - 纯函数：角色清单解析（真实 public/pet/role-packages/index.json 的 8 个角色、跳过 disabled、防御性解析）、取清单（非 2xx / 非 JSON 报错）、
 *   配置解析、桌宠显隐状态与「显示桌宠」要写的值（配置文件锁定时不给）、视图数据（选中项 / 默认角标 / 不在清单里的角色 / 下拉只读 / 角色行文案）、
 *   下拉选项文字与解释面板 meta / 正文；
 * - 写入动作：chooseRole / showPet 的时序（待定 → 写 → 重拉 → 撤待定）、只读 / 忙 / 同值不动、失败回退；容器写入走 updateConfigNamespace('pet')；
 * - 视图：静态渲染（角色一行名称在前下拉在后、说明不在行里、只读 / 写入中 / 清单三态 / 未知角色 / 状态行 + 显示桌宠、六语无串味）
 *   + 元素树上直接触发下拉 onChange / 按钮 onClick；预览页脚一行；
 * - 文案：六语都有完整的 pet 面板文案，枚举显示名与契约取值一一对应，非中文语言不串中文；配置覆盖层五语都有 pet 的 namespace 与 15 个字段
 *  （不依赖 docs/config.example.json 是否已重新生成——那份对照在 config-overlay.test.ts）；提示里引用的字段名 = 同一语言表单里显示的标签
 *  （zh 取 docs/config-reference.md 的注册表原文「标签：说明」，其余取覆盖层）。
 * 本仓库前端测试不带 DOM 环境：交互用「展开元素树 + 调 onChange / onClick」的方式，不渲染 antd 内部。
 */
import fs from 'node:fs';
import path from 'node:path';
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button, Select } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/api/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/admin')>();
  return { ...actual, updateConfigNamespace: vi.fn(async () => ({ namespace: 'pet', version: 3 })) };
});

import * as adminApi from '../src/api/admin';
import {
  PET_OWN_FIELDS,
  PET_PREVIEW_URL,
  PET_ROLE_INDEX_URL,
  PET_ROW_KEYS,
  PetPanelView,
  PetPreviewRow,
  buildPetViewModel,
  buildRoleCards,
  chooseRole,
  createPetDeps,
  describeError,
  fetchPetRoleIndex,
  parseRoleIndex,
  petShowPatch,
  petVisibility,
  readPetConfig,
  registryDefaultRoleId,
  roleFieldText,
  roleHelpMeta,
  roleHelpText,
  roleOptionLabel,
  roleTags,
  showPet,
  type FetchLike,
  type PetActionDeps,
  type PetPanelViewProps,
  type PetRoleEntry,
  type PetViewInputs,
} from '../src/components/settings/PetPanel';
import { en as enConfig } from '../src/i18n/config/en';
import { fr as frConfig } from '../src/i18n/config/fr';
import { ja as jaConfig } from '../src/i18n/config/ja';
import { ko as koConfig } from '../src/i18n/config/ko';
import { ptBR as ptBRConfig } from '../src/i18n/config/pt-BR';
import { ru as ruConfig } from '../src/i18n/config/ru';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useSettingsHelp } from '../src/store/settingsHelp';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').settings.pet;
const en = getMessages('en').settings.pet;
const CJK = /[぀-ヿ一-鿿]/;
/** 契约 §2 的 15 个键（顺序即契约表顺序）。 */
const PET_KEYS = ['enabled', 'role', 'scale', 'uiScale', 'pinMode', 'mouseScheme', 'animationStrength', 'followMouse', 'followRange', 'bubbleSeconds', 'reduceMotion', 'startWithMainHidden', 'allWorkspaces', 'wakeToTalk', 'mode'];
const INDEX_FILE = path.resolve(__dirname, '../public/pet/role-packages/index.json');
/** 真实角色清单（契约 §6：内置角色由这份清单决定，测试不另写一份名单——换一份清单测试照样成立）。 */
const INDEX_JSON = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')) as { roles: Array<Record<string, unknown>> };
/** 清单里该被收下的角色 id（跳过 disabled: true，按展示顺序）——独立于被测的 parseRoleIndex 算一遍。 */
const REGISTRY_ROLES = INDEX_JSON.roles.filter((role) => role.disabled !== true).map((role) => String(role.id));
const REFERENCE_FILE = path.resolve(__dirname, '../../../docs/config-reference.md');
const OVERLAYS = { en: enConfig, fr: frConfig, 'pt-BR': ptBRConfig, ru: ruConfig, ja: jaConfig, ko: koConfig };

/** zh 的 pet 字段标签 = 注册表原文：从 docs/config-reference.md 的 pet 段表格解析（说明列是「标签：说明」）。 */
function zhPetLabels(): Record<string, string> {
  const out: Record<string, string> = {};
  let inPet = false;
  for (const line of fs.readFileSync(REFERENCE_FILE, 'utf8').split('\n')) {
    const heading = /^## `([^`]+)`\s*$/.exec(line);
    if (heading) {
      inPet = heading[1] === 'pet';
      continue;
    }
    const row = inPet ? /^\| `([^`]+)` \| [^|]+ \| .+? \| (?:常用|高级|锁定) \| ([^：|]+)/.exec(line) : null;
    if (row) out[row[1]!] = row[2]!.trim();
  }
  return out;
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useSettingsHelp, { entry: null, fallback: null });
});
afterEach(() => {
  vi.clearAllMocks();
});

// ─── 造数据 ──────────────────────────────────────────────────────────────

const ROLES: PetRoleEntry[] = [
  { id: 'hijiki', name: 'Hijiki', renderer: 'live2d', author: 'Live2D Inc.', license: 'Live2D Free Material License', accent: '#4a4a52' },
  { id: 'haru', name: 'Haru', renderer: 'live2d', author: 'Live2D Inc.', accent: '#5aa9e6' },
  { id: 'orb', name: 'Orb', renderer: 'orb', author: 'CPM-o Desktop' },
];

const KINDS: Record<string, ConfigFieldDescriptor['kind']> = { enabled: 'boolean', followMouse: 'boolean', reduceMotion: 'boolean', startWithMainHidden: 'boolean', role: 'string', pinMode: 'enum', mouseScheme: 'enum', mode: 'enum' };
// role 的缺省是空串（core 侧 pet.role 缺省 '' + blankMeansUnset）：留空 = 「按角色清单的默认角色」
const DEFAULTS: Record<string, unknown> = { enabled: true, role: '', scale: 100, uiScale: 100, pinMode: 'always_on_top', mouseScheme: 'left_start_right_menu', animationStrength: 70, followMouse: true, followRange: 500, bubbleSeconds: 8, reduceMotion: false, startWithMainHidden: false, mode: 'duplex' };
const COMMON = new Set(['enabled', 'role', 'scale', 'pinMode', 'startWithMainHidden']);
const LABELS: Record<string, string> = { enabled: '显示桌宠', role: '角色', pinMode: '置顶方式', scale: '角色大小' };

function field(key: string, value: unknown, extra: Partial<ConfigFieldDescriptor> = {}): ConfigFieldDescriptor {
  return {
    key,
    kind: KINDS[key] ?? 'number',
    defaultValue: DEFAULTS[key],
    value,
    source: 'db',
    uiHint: { label: LABELS[key] ?? key, tier: COMMON.has(key) ? 'common' : 'advanced' },
    ...(key === 'pinMode' ? { enumOptions: ['always_on_top', 'desktop', 'hidden'] } : {}),
    ...(key === 'mode' ? { enumOptions: ['duplex', 'cua'] } : {}),
    ...extra,
  };
}

/** 全量 15 个字段的 pet 描述；values 覆盖取值，files 把对应键标成配置文件提供。 */
function descriptor(values: Record<string, unknown> = {}, files: Record<string, string> = {}, version = 2): ConfigNamespaceDescriptor {
  const fields = PET_KEYS.map((key) => field(key, key in values ? values[key] : DEFAULTS[key], files[key] !== undefined ? { source: 'file', sourceFile: files[key] } : {}));
  return { namespace: 'pet', label: '桌宠', version, fields, ...(Object.keys(files).length > 0 ? { fileOverrides: true } : {}) };
}

function inputs(overrides: Partial<PetViewInputs> = {}): PetViewInputs {
  return { text: zh, descriptor: descriptor(), index: { status: 'ready', roles: ROLES }, ...overrides };
}

function viewProps(overrides: Partial<PetPanelViewProps> = {}, inputOverrides: Partial<PetViewInputs> = {}): PetPanelViewProps {
  const text = overrides.text ?? inputOverrides.text ?? zh;
  return {
    ...buildPetViewModel(inputs({ text, ...inputOverrides })),
    pending: null,
    showing: false,
    onSelectRole: vi.fn(),
    onShow: vi.fn(),
    onRetryRoles: vi.fn(),
    ...overrides,
  };
}

/** 收集元素树里匹配的元素（PetPanelView 自己无 hooks，可直接调用拿元素树；SettingRow 的 label / meta / control 插槽也要进去找）。 */
function collect(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean, out: Array<ReactElement<Record<string, unknown>>> = []): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) collect(child as ReactNode, match, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as ReactElement<Record<string, unknown>>;
  if (match(element)) out.push(element);
  collect(element.props.children as ReactNode, match, out);
  for (const slot of ['label', 'meta', 'control']) {
    if (isValidElement(element.props[slot]) || Array.isArray(element.props[slot])) collect(element.props[slot] as ReactNode, match, out);
  }
  return out;
}
const selectOf = (props: PetPanelViewProps) => collect(PetPanelView(props), (element) => element.type === Select)[0]!;
const buttonsOf = (props: PetPanelViewProps) => collect(PetPanelView(props), (element) => element.type === Button);
const render = (node: ReactElement): string => renderToStaticMarkup(node);
const count = (html: string, needle: string): number => html.split(needle).length - 1;
/** 静态渲染会转义引号：比对文案时按同样规则转义。 */
const escaped = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

// ─── 纯函数 ──────────────────────────────────────────────────────────────

describe('角色清单', () => {
  it('真实 index.json：收下清单里所有没停用的角色（按展示顺序），每个都有名称与合法主题色', () => {
    const roles = parseRoleIndex(INDEX_JSON);
    expect(roles.map((role) => role.id)).toEqual(REGISTRY_ROLES);
    expect(roles.length).toBeGreaterThan(0);
    for (const role of roles) {
      expect(role.name.trim() !== '', role.id).toBe(true);
      expect(role.accent, role.id).toMatch(/^#[0-9a-f]{6}$/i);
      expect(['live2d', 'orb'], role.id).toContain(role.renderer);
    }
  });

  it('真实 index.json：默认角色由清单自己声明（至多一条 default: true），而且在可用角色里', () => {
    const roles = parseRoleIndex(INDEX_JSON);
    expect(INDEX_JSON.roles.filter((role) => role.default === true).length).toBeLessThanOrEqual(1);
    const defaultId = registryDefaultRoleId(roles);
    expect(defaultId).toBeDefined();
    expect(roles.map((role) => role.id)).toContain(defaultId!);
    // 标了 default: true 就是它，没标才回落第一条
    const declared = INDEX_JSON.roles.find((role) => role.default === true);
    expect(defaultId).toBe(declared !== undefined ? String(declared.id) : roles[0]!.id);
  });

  it('registryDefaultRoleId：标了 default: true 的那条胜出（不必排第一）；都没标取第一条；空清单 undefined', () => {
    const marked: PetRoleEntry[] = [
      { id: 'a', name: 'A', renderer: 'live2d' },
      { id: 'b', name: 'B', renderer: 'orb', default: true },
    ];
    expect(registryDefaultRoleId(marked)).toBe('b');
    expect(registryDefaultRoleId([{ id: 'a', name: 'A', renderer: 'live2d' }])).toBe('a');
    expect(registryDefaultRoleId([])).toBeUndefined();
  });

  it('跳过 disabled: true、缺 id、id 重复的条目；名称缺省用 id；renderer 只认 orb；不合法的主题色丢掉；形状不对回空表', () => {
    const roles = parseRoleIndex({
      roles: [
        { id: 'mark', name: 'Mark', disabled: true, disabledReason: '皮肤异常' },
        { id: 'haru', name: ' Haru ', author: 'Live2D Inc.', license: 'Free', version: '1.0.0', theme: { accent: '#5aa9e6' } },
        { name: '没有 id' },
        { id: 'haru', name: '重复的 haru' },
        { id: 'rice', disabled: false, renderer: 'cubism5', theme: { accent: 'red; background: url(x)' } },
        { id: 'orb', renderer: 'orb', theme: { accent: 'rgba(124, 92, 255, 0.9)' } },
        null,
        'hiyori',
      ],
    });
    expect(roles).toEqual([
      { id: 'haru', name: 'Haru', renderer: 'live2d', version: '1.0.0', author: 'Live2D Inc.', license: 'Free', accent: '#5aa9e6' },
      { id: 'rice', name: 'rice', renderer: 'live2d' },
      { id: 'orb', name: 'orb', renderer: 'orb', accent: 'rgba(124, 92, 255, 0.9)' },
    ]);
    expect(parseRoleIndex(undefined)).toEqual([]);
    expect(parseRoleIndex({ roles: 'nope' })).toEqual([]);
    expect(parseRoleIndex([{ id: 'x' }])).toEqual([]);
  });

  it('取清单：请求固定地址；非 2xx 报 HTTP 状态；不是 JSON（SPA 回退答了 index.html）也报错', async () => {
    const ok: FetchLike = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }), json: async () => ({ roles: [{ id: 'orb', renderer: 'orb' }] }) }));
    await expect(fetchPetRoleIndex(ok)).resolves.toEqual([{ id: 'orb', name: 'orb', renderer: 'orb' }]);
    expect(ok).toHaveBeenCalledWith(PET_ROLE_INDEX_URL, { cache: 'no-cache' });
    expect(PET_ROLE_INDEX_URL).toBe('/pet/role-packages/index.json');
    const missing: FetchLike = async () => ({ ok: false, status: 404, headers: new Headers(), json: async () => ({}) });
    await expect(fetchPetRoleIndex(missing)).rejects.toThrow('HTTP 404');
    const html: FetchLike = async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), json: async () => ({}) });
    await expect(fetchPetRoleIndex(html)).rejects.toThrow('HTTP 200 · text/html');
    expect(describeError(new Error('boom'))).toBe('boom');
    expect(describeError('raw')).toBe('raw');
  });
});

describe('配置解析 / 显隐 / 「显示桌宠」', () => {
  it('readPetConfig：未加载 undefined；enabled 缺省为开；默认角色取注册表 defaultValue，缺省留空时 undefined（交给角色清单）', () => {
    expect(readPetConfig(undefined)).toBeUndefined();
    expect(readPetConfig(descriptor({ role: 'haru' }))).toEqual({ role: 'haru', defaultRole: undefined, enabled: true, pinMode: 'always_on_top' });
    expect(readPetConfig({ fields: [] })).toEqual({ role: undefined, defaultRole: undefined, enabled: true, pinMode: undefined });
    expect(readPetConfig({ fields: [field('role', 'orb', { defaultValue: 'orb' })] })?.defaultRole).toBe('orb');
  });

  it('petVisibility：关着 = off（优先于隐藏）；pinMode=hidden = hidden；其余 shown', () => {
    expect(petVisibility(readPetConfig(descriptor()))).toBe('shown');
    expect(petVisibility(readPetConfig(descriptor({ pinMode: 'desktop' })))).toBe('shown');
    expect(petVisibility(readPetConfig(descriptor({ pinMode: 'hidden' })))).toBe('hidden');
    expect(petVisibility(readPetConfig(descriptor({ enabled: false, pinMode: 'hidden' })))).toBe('off');
    expect(petVisibility(undefined)).toBe('shown');
  });

  it('petShowPatch：关着就打开、隐藏就改回始终置顶（两样一次写）；已显示 / 要改的键被配置文件锁住 → 不给', () => {
    expect(petShowPatch(descriptor())).toBeUndefined();
    expect(petShowPatch(undefined)).toBeUndefined();
    expect(petShowPatch(descriptor({ enabled: false }))).toEqual({ enabled: true });
    expect(petShowPatch(descriptor({ pinMode: 'hidden' }))).toEqual({ pinMode: 'always_on_top' });
    expect(petShowPatch(descriptor({ enabled: false, pinMode: 'hidden' }))).toEqual({ enabled: true, pinMode: 'always_on_top' });
    expect(petShowPatch(descriptor({ enabled: false }, { enabled: '/etc/cpm.json' }))).toBeUndefined();
    expect(petShowPatch(descriptor({ enabled: false, pinMode: 'hidden' }, { pinMode: '/etc/cpm.json' }))).toBeUndefined();
    // 锁住的是不相干的键：照常给
    expect(petShowPatch(descriptor({ pinMode: 'hidden' }, { role: '/etc/cpm.json' }))).toEqual({ pinMode: 'always_on_top' });
  });
});

describe('视图数据', () => {
  it('选中项按配置；没设置按默认角色；默认角色打角标；渲染器显示名按语言；角色行文案取注册表字段标签', () => {
    const view = buildPetViewModel(inputs({ descriptor: descriptor({ role: 'orb' }) }));
    expect(view.selectedRole).toBe('orb');
    expect(view.roles.status).toBe('ready');
    expect(view.roles.cards.map((item) => [item.id, item.rendererLabel, item.isDefault])).toEqual([
      ['hijiki', 'Live2D', true],
      ['haru', 'Live2D', false],
      ['orb', '灵动圆球', false],
    ]);
    expect(view.unknownRole).toBeUndefined();
    expect(view.roleLock).toBeUndefined();
    expect(view.visibility).toBe('shown');
    expect(view.canShow).toBe(false);
    expect(view.roleField).toEqual({ label: '角色', help: zh.roleIntro });
    expect(buildPetViewModel(inputs({ descriptor: descriptor({ role: '' }) })).selectedRole).toBe(registryDefaultRoleId(ROLES));
    expect(buildPetViewModel(inputs({ descriptor: undefined })).selectedRole).toBe(registryDefaultRoleId(ROLES));
    expect(buildRoleCards(ROLES, en, 'hijiki').map((item) => item.rendererLabel)).toEqual(['Live2D', 'Live2D', 'Animated orb']);
    expect(roleTags(buildRoleCards(ROLES, zh, 'hijiki')[0]!, zh)).toEqual(['Live2D', '默认']);
    expect(roleTags(buildRoleCards(ROLES, zh, 'hijiki')[2]!, zh)).toEqual(['灵动圆球']);
  });

  it('默认角色数据驱动：注册表钉了就听注册表，留空就听角色清单的 default: true（换一份清单就换默认角色）', () => {
    // 清单里把第二条标成默认：选中项与「默认」角标都跟着它走，代码里不写死角色 id
    const orbDefault: PetRoleEntry[] = [
      { id: 'haru', name: 'Haru', renderer: 'live2d' },
      { id: 'orb', name: 'Orb', renderer: 'orb', default: true },
    ];
    const byIndex = buildPetViewModel(inputs({ descriptor: descriptor({ role: '' }), index: { status: 'ready', roles: orbDefault } }));
    expect(byIndex.selectedRole).toBe('orb');
    expect(byIndex.roles.cards.map((card) => [card.id, card.isDefault])).toEqual([
      ['haru', false],
      ['orb', true],
    ]);
    expect(byIndex.unknownRole).toBeUndefined();
    // core 侧钉了缺省（defaultValue 非空）时以它为准
    const pinned = buildPetViewModel(inputs({ descriptor: { namespace: 'pet', label: '桌宠', version: 2, fields: [field('role', '', { defaultValue: 'haru' })] }, index: { status: 'ready', roles: orbDefault } }));
    expect(pinned.selectedRole).toBe('haru');
    expect(pinned.roles.cards.map((card) => card.isDefault)).toEqual([true, false]);
  });

  it('配置里的角色不在可用清单里：如实提示（清单还在读 / 读失败 / 为空时不判断）', () => {
    expect(buildPetViewModel(inputs({ descriptor: descriptor({ role: 'mark' }) })).unknownRole).toBe('mark');
    expect(buildPetViewModel(inputs({ descriptor: descriptor({ role: 'mark' }), index: { status: 'loading' } })).unknownRole).toBeUndefined();
    expect(buildPetViewModel(inputs({ descriptor: descriptor({ role: 'mark' }), index: { status: 'error', error: 'HTTP 404' } })).unknownRole).toBeUndefined();
    expect(buildPetViewModel(inputs({ descriptor: descriptor({ role: 'mark' }), index: { status: 'ready', roles: [] } })).unknownRole).toBeUndefined();
    expect(buildPetViewModel(inputs({ index: { status: 'error', error: 'HTTP 404' } })).roles).toEqual({ status: 'error', error: 'HTTP 404', cards: [] });
  });

  it('配置文件写了 role：下拉只读并指明文件；别的键被锁不影响；关着 / 隐藏时给状态与按钮', () => {
    const locked = buildPetViewModel(inputs({ descriptor: descriptor({ role: 'haru' }, { role: '/Users/me/.cpm-harness/config.json' }) }));
    expect(locked.roleLock).toContain('/Users/me/.cpm-harness/config.json');
    expect(locked.roleLock).toContain('「角色」');
    expect(buildPetViewModel(inputs({ descriptor: descriptor({}, { scale: '/a.json' }) })).roleLock).toBeUndefined();
    const hidden = buildPetViewModel(inputs({ descriptor: descriptor({ pinMode: 'hidden' }) }));
    expect([hidden.visibility, hidden.canShow]).toEqual(['hidden', true]);
    const offLocked = buildPetViewModel(inputs({ descriptor: descriptor({ enabled: false }, { enabled: '/a.json' }) }));
    expect([offLocked.visibility, offLocked.canShow]).toEqual(['off', false]);
  });

  it('下拉选项文字 / 解释面板 meta 与正文 / 角色行文案兜底；role 是本面板自绘的唯一字段', () => {
    const cards = buildRoleCards(ROLES, zh, 'hijiki');
    expect(roleOptionLabel(cards[0]!, zh)).toBe('Hijiki · Live2D · 默认');
    expect(roleOptionLabel(cards[2]!, zh)).toBe('Orb · 灵动圆球');
    expect(roleHelpMeta(cards[0]!, zh)).toEqual([
      { label: '渲染器', value: 'Live2D' },
      { label: '作者', value: 'Live2D Inc.' },
      { label: '许可', value: 'Live2D Free Material License' },
    ]);
    expect(roleHelpMeta({ ...cards[2]!, version: '2.0' }, zh).map((item) => item.label)).toEqual(['渲染器', '作者', '版本']);
    expect(roleHelpMeta(undefined, zh)).toEqual([]);
    expect(roleHelpText(buildPetViewModel(inputs()), zh)).toBe(zh.roleIntro);
    expect(roleHelpText(buildPetViewModel(inputs({ descriptor: descriptor({ role: 'mark' }, { role: '/a.json' }) })), zh)).toBe(`${zh.roleIntro}\n${zh.unknownRole('mark')}\n${fileLockOf('/a.json')}`);
    expect(roleFieldText(undefined, zh)).toEqual({ label: zh.roleTitle, help: zh.roleIntro });
    expect(roleFieldText({ fields: [{ ...field('role', 'orb'), uiHint: { label: 'Role', help: 'Which pet', tier: 'common' } }] }, zh)).toEqual({ label: 'Role', help: 'Which pet' });
    expect(PET_OWN_FIELDS).toEqual(['role']);
    expect(PET_ROW_KEYS).toEqual({ state: 'pet-state', role: 'role', preview: 'pet-preview' });
  });
});

/** 配置文件锁定提示原文（与 ConfigForm.fileLockHint 同一条文案）。 */
function fileLockOf(file: string): string {
  return getMessages('zh-CN').settings.configForm.fileLockHint(['角色'], [file]);
}

// ─── 写入动作 ─────────────────────────────────────────────────────────────

function fakeDeps(): PetActionDeps & { calls: string[]; onPending: (id: string | null) => void; onShowing: (on: boolean) => void; onError: (error: unknown) => void } {
  const calls: string[] = [];
  return {
    calls,
    save: vi.fn(async (values: Record<string, unknown>) => void calls.push(`save:${JSON.stringify(values)}`)),
    refresh: vi.fn(async () => void calls.push('refresh')),
    onPending: vi.fn((id: string | null) => void calls.push(`pending:${id ?? 'null'}`)),
    onShowing: vi.fn((on: boolean) => void calls.push(`showing:${on}`)),
    onError: vi.fn((error: unknown) => void calls.push(`error:${describeError(error)}`)),
  };
}
const ROLE_CTX = { selectedRole: 'hijiki', locked: false, busy: false };

describe('写入动作', () => {
  it('选别的角色 → 待定 → PUT role → 等配置重拉 → 撤待定；同一个 / 只读 / 忙时不动', async () => {
    const deps = fakeDeps();
    await chooseRole(ROLE_CTX, deps, 'orb');
    expect(deps.calls).toEqual(['pending:orb', 'save:{"role":"orb"}', 'refresh', 'pending:null']);
    for (const [context, id] of [
      [ROLE_CTX, 'hijiki'],
      [{ ...ROLE_CTX, locked: true }, 'orb'],
      [{ ...ROLE_CTX, busy: true }, 'orb'],
    ] as const) {
      const idle = fakeDeps();
      await chooseRole(context, idle, id);
      expect(idle.calls).toEqual([]);
    }
  });

  it('写入失败：撤待定并报错，不重拉；重拉失败不算写入失败', async () => {
    const deps = fakeDeps();
    deps.save = vi.fn(async () => {
      throw new Error('「角色」由配置文件提供');
    });
    await chooseRole(ROLE_CTX, deps, 'haru');
    expect(deps.calls).toEqual(['pending:haru', 'pending:null', 'error:「角色」由配置文件提供']);
    const flaky = fakeDeps();
    flaky.refresh = vi.fn(async () => {
      throw new Error('offline');
    });
    await chooseRole(ROLE_CTX, flaky, 'haru');
    expect(flaky.calls).toEqual(['pending:haru', 'save:{"role":"haru"}', 'pending:null']);
  });

  it('显示桌宠：有值才写，写完重拉；没有可写的值 / 已在写时不动；失败报错', async () => {
    const deps = fakeDeps();
    await showPet({ patch: { enabled: true, pinMode: 'always_on_top' }, busy: false }, deps);
    expect(deps.calls).toEqual(['showing:true', 'save:{"enabled":true,"pinMode":"always_on_top"}', 'refresh', 'showing:false']);
    const idle = fakeDeps();
    await showPet({ patch: undefined, busy: false }, idle);
    await showPet({ patch: { enabled: true }, busy: true }, idle);
    expect(idle.calls).toEqual([]);
    const failing = fakeDeps();
    failing.save = vi.fn(async () => {
      throw new Error('HTTP 400');
    });
    await showPet({ patch: { pinMode: 'always_on_top' }, busy: false }, failing);
    expect(failing.calls).toEqual(['showing:true', 'showing:false', 'error:HTTP 400']);
  });

  it('容器的写入实现：PUT /config/pet 只发要改的键，重拉交给调用方', async () => {
    const refresh = vi.fn(async () => undefined);
    const deps = createPetDeps(refresh);
    await chooseRole(ROLE_CTX, { ...deps, onPending: vi.fn(), onError: vi.fn() }, 'wanko');
    expect(adminApi.updateConfigNamespace).toHaveBeenCalledWith('pet', { role: 'wanko' });
    expect(refresh).toHaveBeenCalledTimes(1);
    await showPet({ patch: petShowPatch(descriptor({ pinMode: 'hidden' })), busy: false }, { ...deps, onShowing: vi.fn(), onError: vi.fn() });
    expect(adminApi.updateConfigNamespace).toHaveBeenLastCalledWith('pet', { pinMode: 'always_on_top' });
  });
});

// ─── 视图（行形态） ────────────────────────────────────────────────────────

describe('PetPanelView 静态渲染', () => {
  it('默认：只有角色一行——名称「角色」在前、下拉在后、选中「Hijiki · Live2D · 默认」；没有状态行；说明不在行里；下拉可用', () => {
    const html = render(<PetPanelView {...viewProps()} />);
    expect(html).toContain(`data-key="${PET_ROW_KEYS.role}"`);
    expect(html).not.toContain(`data-key="${PET_ROW_KEYS.state}"`);
    expect(html).toContain('<span class="cpm-row-label">角色</span>');
    expect(html.indexOf('cpm-row-label')).toBeLessThan(html.indexOf('ant-select'));
    expect(html).toContain('title="Hijiki · Live2D · 默认"');
    expect(html).toContain('data-visibility="shown"');
    expect(html).toContain('data-roles="ready"');
    expect(html).not.toContain(zh.roleIntro);
    expect(html).not.toContain(zh.intro);
    expect(html).not.toContain('ant-select-disabled');
    expect(html).not.toContain('anticon-lock');
    expect(html).not.toContain(`data-key="${PET_ROW_KEYS.state}"`);
    expect(html).not.toContain(zh.stateHidden);
  });

  it('写入中：下拉禁用 + 转圈；配置文件锁定：下拉禁用 + 名称旁锁图标（aria-label 指明文件）', () => {
    const pending = render(<PetPanelView {...viewProps({ pending: 'orb' })} />);
    expect(pending).toContain('ant-select-disabled');
    expect(pending).toContain('anticon-loading');
    const locked = render(<PetPanelView {...viewProps({}, { descriptor: descriptor({ role: 'haru' }, { role: '/etc/cpm.json' }) })} />);
    expect(locked).toContain('ant-select-disabled');
    expect(locked).toContain('title="Haru · Live2D"');
    expect(locked).toContain('anticon-lock');
    expect(locked).toContain('/etc/cpm.json');
  });

  it('清单三态：读取中下拉禁用 + 转圈；读失败名称旁报错 + 「重新读取」；为空只剩禁用下拉；配置里的角色不在清单里 → 警告图标 + 下拉显示原样 id', () => {
    const loading = render(<PetPanelView {...viewProps({}, { index: { status: 'loading' } })} />);
    expect(loading).toContain('data-roles="loading"');
    expect(loading).toContain('ant-select-disabled');
    expect(loading).toContain('anticon-loading');
    const failed = render(<PetPanelView {...viewProps({}, { index: { status: 'error', error: 'HTTP 404' } })} />);
    expect(failed).toContain(escaped(zh.rolesFailed('HTTP 404')));
    expect(failed).toContain(zh.rolesRetry);
    expect(failed).toContain('cpm-cfg-error');
    const empty = render(<PetPanelView {...viewProps({}, { index: { status: 'ready', roles: [] } })} />);
    expect(empty).toContain('ant-select-disabled');
    expect(empty).not.toContain(zh.rolesRetry);
    const unknown = render(<PetPanelView {...viewProps({}, { descriptor: descriptor({ role: 'mark' }) })} />);
    expect(unknown).toContain('anticon-exclamation-circle');
    expect(unknown).toContain('title="mark"');
    expect(unknown).toContain(escaped(zh.unknownRole('mark')));
  });

  it('关着：不出状态行（紧凑行的「显示桌宠」开关是唯一表达）；已开启但暂时隐藏：状态行（warn）+「显示桌宠」；置顶方式被配置文件锁住时只有状态行没有按钮', () => {
    // IA 1015 · 08-07：关着时同一件事只说一处
    const off = render(<PetPanelView {...viewProps({}, { descriptor: descriptor({ enabled: false }) })} />);
    expect(off).toContain('data-visibility="off"');
    expect(off).not.toContain(`data-key="${PET_ROW_KEYS.state}"`);
    expect(count(off, 'cpm-pet-show')).toBe(0);
    // 关着且置顶方式也是 hidden：仍然只有开关一处（打开开关后才进入「暂时隐藏」）
    const offHidden = render(<PetPanelView {...viewProps({}, { descriptor: descriptor({ enabled: false, pinMode: 'hidden' }) })} />);
    expect(offHidden).not.toContain(`data-key="${PET_ROW_KEYS.state}"`);
    const hidden = render(<PetPanelView {...viewProps({}, { descriptor: descriptor({ pinMode: 'hidden' }) })} />);
    expect(hidden).toContain(`data-key="${PET_ROW_KEYS.state}"`);
    expect(hidden).toContain('data-status="warn"');
    expect(hidden).toContain(zh.stateHidden);
    expect(hidden).toContain(zh.show);
    expect(hidden.indexOf(`data-key="${PET_ROW_KEYS.state}"`)).toBeLessThan(hidden.indexOf(`data-key="${PET_ROW_KEYS.role}"`));
    const lockedHidden = render(<PetPanelView {...viewProps({}, { descriptor: descriptor({ pinMode: 'hidden' }, { pinMode: '/a.json' }) })} />);
    expect(lockedHidden).toContain(zh.stateHidden);
    expect(lockedHidden).not.toContain(zh.show);
    expect(count(lockedHidden, 'cpm-pet-show')).toBe(0);
  });

  it('英文：面板自己的文案没有中文串味（角色名 / 作者是清单数据，这里造的是英文；角色行名称来自注册表覆盖层，这里直接给英文）', () => {
    const english = render(<PetPanelView {...viewProps({ text: en, pending: 'haru', roleField: { label: 'Character', help: en.roleIntro } }, { text: en, descriptor: descriptor({ role: 'mark', pinMode: 'hidden' }) })} />);
    expect(english).not.toMatch(CJK);
    expect(english).toContain(en.stateHidden);
    expect(english).toContain(escaped(en.unknownRole('mark')));
  });

  it('预览页脚一行：名称「在浏览器预览」+ 按钮「打开」；说明不在行里', () => {
    const html = render(<PetPreviewRow />);
    expect(html).toContain(`data-key="${PET_ROW_KEYS.preview}"`);
    expect(html).toContain(zh.preview);
    expect(html).toContain(zh.previewOpen);
    expect(html).toContain('cpm-pet-preview');
    expect(html).not.toContain(zh.previewHint);
    expect(PET_PREVIEW_URL).toBe('/pet');
  });
});

describe('PetPanelView 交互', () => {
  it('下拉 onChange → onSelectRole(id)；下拉里有三个角色选项', () => {
    const props = viewProps();
    const select = selectOf(props);
    expect((select.props.options as Array<{ value: string }>).map((option) => option.value)).toEqual(['hijiki', 'haru', 'orb']);
    (select.props.onChange as (value: string) => void)('orb');
    expect(props.onSelectRole).toHaveBeenCalledWith('orb');
    expect(select.props.disabled).toBe(false);
  });

  it('只读或写入在路上：下拉 disabled', () => {
    expect(selectOf(viewProps({ pending: 'haru' })).props.disabled).toBe(true);
    expect(selectOf(viewProps({}, { descriptor: descriptor({}, { role: '/a.json' }) })).props.disabled).toBe(true);
    expect(selectOf(viewProps({}, { index: { status: 'loading' } })).props.disabled).toBe(true);
  });

  it('「显示桌宠」→ onShow；「重新读取」→ onRetryRoles', () => {
    const props = viewProps({}, { descriptor: descriptor({ pinMode: 'hidden' }) });
    const show = buttonsOf(props).find((element) => element.props.className === 'cpm-pet-show')!;
    (show.props.onClick as () => void)();
    expect(props.onShow).toHaveBeenCalledTimes(1);
    const failed = viewProps({}, { index: { status: 'error', error: 'HTTP 500' } });
    const retry = buttonsOf(failed).find((element) => element.props.className === 'cpm-pet-roles-retry')!;
    (retry.props.onClick as () => void)();
    expect(failed.onRetryRoles).toHaveBeenCalledTimes(1);
  });
});

// ─── 文案 ────────────────────────────────────────────────────────────────

describe('桌宠文案（六语）', () => {
  it('每种语言：渲染器两种、枚举显示名与契约取值一一对应、函数文案带上参数、行形态新增键齐全', () => {
    for (const locale of LOCALES) {
      const text = getMessages(locale).settings.pet;
      expect(Object.keys(text.renderers).sort(), locale).toEqual(['live2d', 'orb']);
      expect(Object.keys(text.options).sort(), locale).toEqual(['mode', 'mouseScheme', 'pinMode']);
      expect(Object.keys(text.options.pinMode), locale).toEqual(['always_on_top', 'desktop', 'hidden']);
      expect(Object.keys(text.options.mouseScheme), locale).toEqual(['left_start_right_menu', 'left_start_right_stop', 'left_toggle_right_menu']);
      expect(Object.keys(text.options.mode), locale).toEqual(['duplex', 'cua']);
      for (const label of [...Object.values(text.options.pinMode), ...Object.values(text.options.mouseScheme), ...Object.values(text.options.mode), ...Object.values(text.renderers), text.previewOpen, ...Object.values(text.meta)]) {
        expect(label.trim() !== '', locale).toBe(true);
      }
      expect(Object.keys(text.meta), locale).toEqual(['renderer', 'author', 'license', 'version']);
      expect(text.unknownRole('zzz'), locale).toContain('zzz');
      expect(text.author('Live2D Inc.'), locale).toContain('Live2D Inc.');
      expect(text.rolesFailed('HTTP 404'), locale).toContain('HTTP 404');
      const special = getMessages(locale).settings.special.pet;
      expect(special.label.trim() !== '' && special.description.trim() !== '', locale).toBe(true);
      expect(special.description, locale).toContain('CPM-o Desktop.app');
      // 桌宠是设置弹窗的独立分组：分组标签 / 描述在 sections.pet
      const section = getMessages(locale).settings.sections.pet;
      expect(section.label.trim() !== '' && section.description.trim() !== '', locale).toBe(true);
    }
  });

  it('非中文语言的桌宠文案里没有中文（日文按假名 / 汉字混排，不查）', () => {
    for (const locale of ['en', 'fr', 'pt-BR', 'ru', 'ko'] as const) {
      const text = getMessages(locale).settings;
      const strings = JSON.stringify({ pet: text.pet, section: text.sections.pet, special: text.special.pet });
      expect(strings, locale).not.toMatch(/[一-鿿]/);
    }
  });

  it('配置覆盖层：五语都有 namespace pet（含说明）与契约 §2 的 15 个字段；en 每个字段都有说明', () => {
    for (const [name, overlay] of Object.entries(OVERLAYS)) {
      const namespace = overlay.namespaces.pet;
      expect(namespace?.label.trim() !== '' && typeof namespace?.description === 'string' && namespace.description.trim() !== '', name).toBe(true);
      expect(Object.keys(overlay.fields).filter((key) => key.startsWith('pet.')), name).toEqual(PET_KEYS.map((key) => `pet.${key}`));
      for (const key of PET_KEYS) expect(overlay.fields[`pet.${key}`]?.label.trim() !== '', `${name} pet.${key}`).toBe(true);
    }
    for (const key of PET_KEYS) {
      const text = enConfig.fields[`pet.${key}`];
      expect(typeof text?.help === 'string' && text.help.trim() !== '', key).toBe(true);
      expect(`${text?.label} ${text?.help}`, key).not.toMatch(CJK);
    }
    // 文案不点名任何具体角色（默认角色由角色清单决定，内外两版清单不同、共用这一份文案）
    const roleHelp = enConfig.fields['pet.role']?.help ?? '';
    expect(roleHelp).toMatch(/empty/i);
    for (const overlay of Object.values(OVERLAYS)) {
      const text = `${overlay.namespaces.pet?.description ?? ''} ${overlay.fields['pet.role']?.help ?? ''}`;
      expect(text).not.toMatch(/hijiki|live2d/i);
    }
  });

  it('提示里引用的字段名 = 同一语言表单里显示的标签（zh 是注册表原文，其余是覆盖层）；字段与契约 §2 一致', () => {
    const zhLabels = zhPetLabels();
    expect(Object.keys(zhLabels)).toEqual(PET_KEYS);
    const label = (locale: string, key: string): string => (locale === 'zh-CN' ? zhLabels[key]! : OVERLAYS[locale as keyof typeof OVERLAYS].fields[`pet.${key}`]!.label);
    for (const locale of LOCALES) {
      const text = getMessages(locale).settings;
      expect(text.special.pet.description, locale).toContain(label(locale, 'mouseScheme'));
    }
  });
});
