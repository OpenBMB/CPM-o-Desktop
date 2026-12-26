/**
 * 设置 › 外观面板（components/settings/AppearancePanel.tsx）：
 * - 纯函数：当前效果 / 本机能力文案、配色卡数据与角标、配置解析、视图数据（选中项、配置文件锁定、减少透明度）；
 * - 点选动作：setTheme / setPalette 被 mock，验证何时写、写什么、停用时先启用再切、失败回退；
 * - 视图：静态渲染（选中标识、角标、只读、提示、六语无串味）+ 元素树上直接触发点击 / 键盘；
 * - 文案：六语都覆盖全部配色方案（名称 + 一句话），外观面必写的几句在基准语言里；
 * - 透明度区：视图数据（值的来源、可不可调、按材质的说明、配置文件锁定）、chooseTransparency（setTransparency 已 mock，同一次写入只报一次错）、
 *   静态渲染（灰掉 / 说明 / 恢复默认只在非默认值时出现）、滑杆与「恢复默认」的回调、视图不接回调时自己走 setTransparency。
 * 本仓库前端测试不带 DOM 环境：交互用「展开自有纯组件 + 调 onClick / onKeyDown」的方式，不渲染 antd 内部。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Alert, Button, Slider } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/theme/appearance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/theme/appearance')>();
  return { ...actual, setTheme: vi.fn(async () => {}), setPalette: vi.fn(async () => {}), setTransparency: vi.fn(async () => {}) };
});
vi.mock('../src/api/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/admin')>();
  return { ...actual, updateConfigNamespace: vi.fn(async () => ({ namespace: 'appearance', version: 2 })) };
});

import * as adminApi from '../src/api/admin';
import * as appearanceModule from '../src/theme/appearance';
import { DEFAULT_PALETTE_ID, PALETTES } from '../src/theme/palettes';
import {
  AppearancePanelView,
  AppearanceRowsView,
  PaletteCard,
  PaletteSwatches,
  ThemeOption,
  TransparencyControl,
  TransparencySection,
  buildAppearanceViewModel,
  buildPaletteCards,
  choosePalette,
  chooseTheme,
  chooseTransparency,
  createAppearanceDeps,
  describeAppearance,
  describeButtons,
  describeCapability,
  describeSaveError,
  describeTransparency,
  paletteBadges,
  paletteRowHelp,
  paletteSwatchHelp,
  readAppearanceConfig,
  rgbTriple,
  styleRowHelp,
  transparencyRowHelp,
  transparencyRowVisible,
  type AppearanceActionContext,
  type AppearanceActionDeps,
  type AppearanceEffectInput,
  type AppearancePanelViewProps,
  type AppearanceViewInputs,
  type TransparencyActionContext,
} from '../src/components/settings/AppearancePanel';
import { Segmented } from 'antd';
import { getMessages } from '../src/i18n/messages';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

const zh = getMessages('zh-CN').settings.appearance;
const en = getMessages('en').settings.appearance;
const ja = getMessages('ja').settings.appearance;
const CJK = /[぀-ヿ一-鿿]/;
const IDS = ['ocean', 'terracotta', 'mint', 'violet', 'rose', 'graphite', 'aurora', 'cyber', 'nebula'];

beforeEach(() => {
  useLocaleStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
});
afterEach(() => {
  vi.clearAllMocks();
});

// ─── 造数据 ──────────────────────────────────────────────────────────────

const RESOLVED: AppearanceEffectInput & { palette: string; dark: boolean } = {
  preference: 'glass',
  theme: 'glass',
  material: 'css',
  nativeMaterial: null,
  refraction: false,
  reducedTransparency: false,
  palette: 'ocean',
  dark: false,
};

function field(key: string, value: unknown, extra: Partial<ConfigFieldDescriptor> = {}): ConfigFieldDescriptor {
  const label = key === 'theme' ? '界面风格' : key === 'palette' ? '配色' : key === 'transparency' ? '透明度' : '应用外观设置';
  const kind = key === 'enabled' ? 'boolean' : key === 'transparency' ? 'number' : 'enum';
  return { key, kind, defaultValue: value, value, source: 'db', uiHint: { label, tier: 'common' }, ...extra };
}

function descriptor(values: { theme?: unknown; palette?: unknown; enabled?: unknown; transparency?: unknown }, files: Partial<Record<'theme' | 'palette' | 'enabled' | 'transparency', string>> = {}): ConfigNamespaceDescriptor {
  const fields = (['enabled', 'theme', 'palette', 'transparency'] as const)
    .filter((key) => key in values)
    .map((key) => field(key, values[key], files[key] !== undefined ? { source: 'file', sourceFile: files[key] } : {}));
  return { namespace: 'appearance', label: '外观', version: 2, fields };
}

function inputs(overrides: Partial<AppearanceViewInputs> = {}): AppearanceViewInputs {
  return { text: zh, resolved: RESOLVED, descriptor: descriptor({ theme: 'glass', palette: 'ocean', enabled: true }), shellMaterial: undefined, palettes: PALETTES, defaultPaletteId: DEFAULT_PALETTE_ID, ...overrides };
}

function viewProps(overrides: Partial<AppearancePanelViewProps> = {}): AppearancePanelViewProps {
  const text = overrides.text ?? zh;
  return {
    ...buildAppearanceViewModel(inputs({ text })),
    pending: null,
    onSelectTheme: vi.fn(),
    onSelectPalette: vi.fn(),
    ...overrides,
  };
}

/** 展开自有纯组件（ThemeOption / PaletteCard 无 hooks，可直接调用），收集匹配的宿主 / antd 元素。 */
const EXPAND = new Set<unknown>([ThemeOption, PaletteCard, TransparencySection]);
function collect(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean, out: Array<ReactElement<Record<string, unknown>>> = []): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) collect(child as ReactNode, match, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as ReactElement<Record<string, unknown>>;
  if (typeof element.type === 'function' && EXPAND.has(element.type)) {
    return collect((element.type as (props: unknown) => ReactNode)(element.props), match, out);
  }
  if (match(element)) out.push(element);
  collect(element.props.children as ReactNode, match, out);
  return out;
}
const radios = (props: AppearancePanelViewProps) => collect(AppearancePanelView(props), (element) => element.props.role === 'radio');
const paletteRadio = (props: AppearancePanelViewProps, id: string) => radios(props).find((element) => element.props['data-palette'] === id)!;
const themeRadio = (props: AppearancePanelViewProps, value: string) => radios(props).find((element) => element.props['data-value'] === value)!;
const count = (html: string, needle: string): number => html.split(needle).length - 1;

// ─── 纯函数 ──────────────────────────────────────────────────────────────

describe('当前效果 / 本机能力', () => {
  it('标准 / 减少透明度 / 原生材质 / CSS 绘制（含折射）/ 原生没生效', () => {
    expect(describeAppearance({ ...RESOLVED, preference: 'standard', theme: 'standard' }, zh)).toBe(zh.effectStandard);
    expect(describeAppearance({ ...RESOLVED, theme: 'standard', reducedTransparency: true }, zh)).toBe(zh.effectStandardReduced);
    expect(describeAppearance({ ...RESOLVED, material: 'native', nativeMaterial: 'liquid-glass' }, zh)).toBe('macOS 原生 Liquid Glass');
    expect(describeAppearance({ ...RESOLVED, material: 'native', nativeMaterial: 'mica' }, en)).toBe('Windows Mica');
    expect(describeAppearance({ ...RESOLVED, material: 'native', nativeMaterial: null }, zh)).toBe(zh.effectNative);
    expect(describeAppearance({ ...RESOLVED, nativeMaterial: 'none' }, zh)).toBe(zh.effectCssFallback);
    expect(describeAppearance(RESOLVED, zh)).toBe('浏览器 CSS 绘制');
    expect(describeAppearance({ ...RESOLVED, refraction: true }, en)).toBe(en.effectCssRefraction);
  });

  it('按钮画法：只在液态玻璃档显示；壳报 nativeGlass 时是系统原生 Liquid Glass，否则 CSS 绘制', () => {
    expect(describeButtons({ theme: 'standard', nativeGlass: true }, zh)).toBeUndefined();
    expect(describeButtons({ theme: 'glass', nativeGlass: true }, zh)).toBe('按钮：系统原生液态玻璃（macOS 26）');
    expect(describeButtons({ theme: 'glass', nativeGlass: false }, en)).toBe('Buttons: drawn with CSS');
    expect(describeButtons({ theme: 'glass' }, zh)).toBe(zh.buttonsCss);
  });

  it('保存失败提示：回读没生效给本语言原因，其余用错误原文', () => {
    const notApplied = Object.assign(new Error('界面风格没有生效（可能被配置文件锁定）'), { name: 'AppearanceNotAppliedError' });
    expect(describeSaveError(notApplied, en)).toBe(en.saveFailed(en.notApplied));
    expect(describeSaveError(notApplied, en)).not.toMatch(CJK);
    expect(describeSaveError(new Error('HTTP 500'), zh)).toBe('外观保存失败：HTTP 500');
    expect(describeSaveError('boom', zh)).toBe('外观保存失败：boom');
  });

  it('本机能力：浏览器里不显示；none = CSS 绘制；有材质时带材质名', () => {
    expect(describeCapability(undefined, zh)).toBeUndefined();
    expect(describeCapability('none', zh)).toBe(zh.capabilityNone);
    expect(describeCapability('liquid-glass', zh)).toBe('本机支持 macOS 原生 Liquid Glass');
    expect(describeCapability('vibrancy', en)).toBe('Available on this device: Native macOS vibrancy');
  });
});

describe('配色卡数据', () => {
  it('9 套方案按设置页顺序；海盐蓝默认；暗色 = cyber / nebula；渐变 = aurora / cyber / nebula', () => {
    const cards = buildPaletteCards(PALETTES, zh, DEFAULT_PALETTE_ID);
    expect(cards.map((card) => card.id)).toEqual(IDS);
    expect(cards.filter((card) => card.isDefault).map((card) => card.id)).toEqual(['ocean']);
    expect(cards.filter((card) => card.dark).map((card) => card.id)).toEqual(['cyber', 'nebula']);
    expect(cards.filter((card) => card.gradient).map((card) => card.id)).toEqual(['aurora', 'cyber', 'nebula']);
    for (const card of cards) expect(card.accentGradient === null).toBe(!card.gradient);
    expect(cards.find((card) => card.id === 'ocean')).toMatchObject({ name: '海盐蓝', description: zh.palettes.ocean.description });
    for (const card of cards) expect(card.swatches.length).toBeGreaterThanOrEqual(3);
  });

  it('角标顺序 默认 → 暗色 → 渐变；文案包里没有的方案名称回落 id', () => {
    const [card] = buildPaletteCards([{ id: 'cyber', dark: true, swatches: ['#000000'], accentGradient: 'linear-gradient(#000, #fff)' }], en, 'cyber');
    expect(paletteBadges(card!, en).map((badge) => badge.label)).toEqual(['Default', 'Dark', 'Gradient']);
    const [unknown] = buildPaletteCards([{ id: 'sunset', swatches: ['#FF8800'], accentGradient: null }], zh, 'ocean');
    expect(unknown).toMatchObject({ name: 'sunset', description: '', dark: false, gradient: false, accentGradient: null });
    expect(paletteBadges(unknown!, zh)).toEqual([]);
    const [withFallback] = buildPaletteCards([{ id: 'sunset', swatches: ['#FF8800'], name: '日落', desc: '暖橙' }], en, 'ocean');
    expect(withFallback).toMatchObject({ name: '日落', description: '暖橙' });
  });

  it('rgbTriple：十六进制与 rgb(a) 都认，别的回 null', () => {
    expect(rgbTriple('#29261B')).toBe('41, 38, 27');
    expect(rgbTriple('rgba(22, 34, 58, 0.56)')).toBe('22, 34, 58');
    expect(rgbTriple('var(--x)')).toBeNull();
  });
});

describe('配置解析 / 视图数据', () => {
  it('readAppearanceConfig：未加载 undefined；enabled 缺省为开；非法风格不认', () => {
    expect(readAppearanceConfig(undefined)).toBeUndefined();
    expect(readAppearanceConfig(descriptor({ theme: 'standard', palette: 'mint' }))).toEqual({ theme: 'standard', palette: 'mint', enabled: true });
    expect(readAppearanceConfig(descriptor({ theme: 'neon', enabled: false }))).toEqual({ theme: undefined, palette: undefined, enabled: false });
  });

  it('选中项按配置；配置未加载时按解析结果（首帧缓存）', () => {
    const loaded = buildAppearanceViewModel(inputs({ descriptor: descriptor({ theme: 'standard', palette: 'cyber', enabled: true }) }));
    expect([loaded.selectedTheme, loaded.selectedPalette, loaded.enabled]).toEqual(['standard', 'cyber', true]);
    const early = buildAppearanceViewModel(inputs({ descriptor: undefined, resolved: { ...RESOLVED, preference: 'standard', palette: 'rose' } }));
    expect([early.selectedTheme, early.selectedPalette]).toEqual(['standard', 'rose']);
    expect(early.styleLock).toBeUndefined();
    expect(early.paletteLock).toBeUndefined();
  });

  it('配置文件写了哪个键就锁哪一区（提示指明文件），另一区照常可改', () => {
    const file = '/Users/me/.cpm-harness/config.json';
    const palette = buildAppearanceViewModel(inputs({ descriptor: descriptor({ theme: 'glass', palette: 'graphite', enabled: true }, { palette: file }) }));
    expect(palette.paletteLock).toContain(file);
    expect(palette.paletteLock).toContain('「配色」');
    expect(palette.styleLock).toBeUndefined();
    const theme = buildAppearanceViewModel(inputs({ descriptor: descriptor({ theme: 'standard', palette: 'ocean', enabled: true }, { theme: file }) }));
    expect(theme.styleLock).toContain('「界面风格」');
    expect(theme.paletteLock).toBeUndefined();
  });

  it('「应用外观设置」关闭：风格恒为标准；enabled 由配置文件提供时风格区也只读', () => {
    const off = buildAppearanceViewModel(inputs({ descriptor: descriptor({ theme: 'glass', palette: 'ocean', enabled: false }) }));
    expect([off.enabled, off.selectedTheme, off.styleLock]).toEqual([false, 'standard', undefined]);
    const lockedOff = buildAppearanceViewModel(inputs({ descriptor: descriptor({ theme: 'glass', palette: 'ocean', enabled: false }, { enabled: '/etc/cpm.json' }) }));
    expect(lockedOff.styleLock).toContain('/etc/cpm.json');
  });

  it('预览按当前配色：暗色 / 渐变；减少透明度只在选中液态玻璃时提示', () => {
    const cyber = buildAppearanceViewModel(inputs({ resolved: { ...RESOLVED, palette: 'cyber', dark: true }, descriptor: descriptor({ theme: 'glass', palette: 'cyber', enabled: true }) }));
    expect(cyber.previewPalette.dark).toBe(true);
    expect(cyber.previewPalette.accentGradient).toMatch(/^linear-gradient/);
    const ocean = buildAppearanceViewModel(inputs());
    expect(ocean.previewPalette).toEqual({ dark: false, accentGradient: null });
    expect(buildAppearanceViewModel(inputs({ resolved: { ...RESOLVED, theme: 'standard', reducedTransparency: true } })).reducedWhileGlass).toBe(true);
    const standard = buildAppearanceViewModel(inputs({ resolved: { ...RESOLVED, reducedTransparency: true }, descriptor: descriptor({ theme: 'standard', palette: 'ocean', enabled: true }) }));
    expect(standard.reducedWhileGlass).toBe(false);
  });
});

// ─── 点选动作（setTheme / setPalette 已 mock） ──────────────────────────────────

function fakeDeps(): AppearanceActionDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    setTheme: vi.fn(async (theme) => void calls.push(`theme:${theme}`)),
    setPalette: vi.fn(async (id) => void calls.push(`palette:${id}`)),
    enable: vi.fn(async () => void calls.push('enable')),
    onPending: vi.fn((choice) => void calls.push(`pending:${choice === null ? 'null' : `${choice.kind}=${choice.value}`}`)),
    onError: vi.fn((error) => void calls.push(`error:${String(error)}`)),
  };
}
const CONTEXT: AppearanceActionContext = { enabled: true, selectedTheme: 'glass', selectedPalette: 'ocean', styleLocked: false, paletteLocked: false, busy: false };

describe('点选动作', () => {
  it('选别的配色 → 标记待刷新并 setPalette；同一个 / 只读 / 忙时不动', async () => {
    const deps = fakeDeps();
    await choosePalette(CONTEXT, deps, 'cyber');
    expect(deps.calls).toEqual(['pending:palette=cyber', 'palette:cyber']);
    for (const context of [CONTEXT, { ...CONTEXT, paletteLocked: true }, { ...CONTEXT, busy: true }]) {
      const idle = fakeDeps();
      await choosePalette(context, idle, context === CONTEXT ? 'ocean' : 'mint');
      expect(idle.calls).toEqual([]);
    }
  });

  it('切界面风格 → setTheme；与当前相同 / 只读时不动', async () => {
    const deps = fakeDeps();
    await chooseTheme(CONTEXT, deps, 'standard');
    expect(deps.calls).toEqual(['pending:theme=standard', 'theme:standard']);
    const same = fakeDeps();
    await chooseTheme(CONTEXT, same, 'glass');
    await chooseTheme({ ...CONTEXT, styleLocked: true }, same, 'standard');
    expect(same.calls).toEqual([]);
  });

  it('「应用外观设置」关闭时：选液态玻璃先启用再切；选标准不动（本来就是标准）', async () => {
    const deps = fakeDeps();
    await chooseTheme({ ...CONTEXT, enabled: false, selectedTheme: 'standard' }, deps, 'glass');
    expect(deps.calls).toEqual(['pending:theme=glass', 'enable', 'theme:glass']);
    const idle = fakeDeps();
    await chooseTheme({ ...CONTEXT, enabled: false, selectedTheme: 'standard' }, idle, 'standard');
    expect(idle.calls).toEqual([]);
  });

  it('写入失败：撤掉待刷新并报错（页面不重载，可再点）', async () => {
    const deps = fakeDeps();
    deps.setPalette = vi.fn(async () => {
      throw new Error('boom');
    });
    await choosePalette(CONTEXT, deps, 'mint');
    expect(deps.calls).toEqual(['pending:palette=mint', 'pending:null', 'error:Error: boom']);
  });

  it('容器的写入实现：配色 / 风格走 theme/appearance 的 setPalette / setTheme，启用走配置接口且在切换之前', async () => {
    const onPending = vi.fn();
    const onError = vi.fn();
    const deps = createAppearanceDeps({ onPending, onError });
    await choosePalette(CONTEXT, deps, 'aurora');
    expect(appearanceModule.setPalette).toHaveBeenCalledWith('aurora');
    await chooseTheme({ ...CONTEXT, enabled: false, selectedTheme: 'standard' }, deps, 'glass');
    expect(adminApi.updateConfigNamespace).toHaveBeenCalledWith('appearance', { enabled: true });
    expect(appearanceModule.setTheme).toHaveBeenCalledWith('glass');
    const enableOrder = vi.mocked(adminApi.updateConfigNamespace).mock.invocationCallOrder[0]!;
    const themeOrder = vi.mocked(appearanceModule.setTheme).mock.invocationCallOrder[0]!;
    expect(enableOrder).toBeLessThan(themeOrder);
    expect(onError).not.toHaveBeenCalled();
    expect(onPending).toHaveBeenCalledWith({ kind: 'palette', value: 'aurora' });
  });
});

// ─── 视图 ────────────────────────────────────────────────────────────────

describe('AppearancePanelView 静态渲染', () => {
  it('默认：液态玻璃 + 海盐蓝选中，9 张配色卡，角标齐全，必写的说明都在', () => {
    const html = renderToStaticMarkup(<AppearancePanelView {...viewProps()} />);
    expect(html).toMatch(/aria-checked="true"[^>]*data-value="glass"/);
    expect(html).toMatch(/aria-checked="false"[^>]*data-value="standard"/);
    for (const id of IDS) expect(html).toContain(`data-palette="${id}"`);
    expect(html).toMatch(/aria-checked="true"[^>]*data-palette="ocean"/);
    expect(count(html, 'aria-checked="true"')).toBe(2);
    expect(count(html, 'data-badge="dark"')).toBe(2);
    expect(count(html, 'data-badge="gradient"')).toBe(3);
    expect(count(html, 'data-badge="default"')).toBe(2);
    expect(html).toContain('液态玻璃（默认）：观感更好，占用更多 GPU / 电量');
    expect(html).toContain('关闭后回到标准界面，资源占用更低');
    expect(html).toContain('切换后界面会刷新');
    expect(html).toContain('当前效果');
    expect(html).toContain(zh.buttonsCss);
    // 多彩方案的第一格色块画渐变
    const aurora = html.slice(html.indexOf('data-palette="aurora"'), html.indexOf('data-palette="cyber"'));
    expect(aurora).toMatch(/cpm-palette-swatch" style="flex:1\.6;background:linear-gradient/);
    expect(html).toContain('cpm-card');
    expect(html).toContain('cpm-palette-card');
    expect(html).not.toContain('aria-disabled="true"');
  });

  it('配置文件锁定：两区只读 + 指明文件；系统减少透明度与模块停用各有提示', () => {
    const html = renderToStaticMarkup(<AppearancePanelView {...viewProps({ styleLock: '「界面风格」由 /a.json 提供', paletteLock: '「配色」由 /b.json 提供' })} />);
    expect(count(html, 'aria-disabled="true"')).toBe(11);
    expect(html).toContain('/a.json');
    expect(html).toContain('/b.json');
    expect(count(html, zh.readonly)).toBe(2);
    const reduced = renderToStaticMarkup(<AppearancePanelView {...viewProps({ reducedWhileGlass: true })} />);
    expect(reduced).toContain(zh.reducedTransparency);
    const off = renderToStaticMarkup(<AppearancePanelView {...viewProps({ enabled: false })} />);
    expect(off).toContain(zh.disabled);
    expect(off).toContain(zh.reenable);
    expect(off).toMatch(/aria-checked="true"[^>]*data-value="standard"/);
    const offLocked = renderToStaticMarkup(<AppearancePanelView {...viewProps({ enabled: false, styleLock: '/c.json' })} />);
    expect(offLocked).not.toContain(zh.reenable);
  });

  it('写入在路上：全部卡片暂不可点，提示「即将刷新」', () => {
    const html = renderToStaticMarkup(<AppearancePanelView {...viewProps({ pending: { kind: 'palette', value: 'mint' } })} />);
    // 2 张风格卡 + 9 张配色卡 + 透明度滑杆（页面马上重载，拖了也白拖）
    expect(count(html, 'aria-disabled="true"')).toBe(12);
    expect(html).toMatch(/aria-busy="true"[^>]*data-palette="mint"/);
    expect(html).toContain(zh.reloading);
  });

  it('英文 / 日文：整块没有中文串味，关键文案换成对应语言', () => {
    const english = renderToStaticMarkup(<AppearancePanelView {...viewProps({ text: en, reducedWhileGlass: true, enabled: false })} />);
    expect(english).not.toMatch(CJK);
    expect(english).toContain('Sea Salt Blue');
    expect(english).toContain(en.styleIntro);
    const japanese = renderToStaticMarkup(<AppearancePanelView {...viewProps({ text: ja })} />);
    expect(japanese).toContain('シーソルトブルー');
    expect(japanese).toContain(ja.paletteIntro);
    expect(japanese).not.toContain('海盐蓝');
  });
});

describe('AppearancePanelView 交互', () => {
  it('点配色卡 / 回车 / 空格 → onSelectPalette(id)；其他键不触发', () => {
    const props = viewProps();
    const cyber = paletteRadio(props, 'cyber');
    (cyber.props.onClick as () => void)();
    const preventDefault = vi.fn();
    (cyber.props.onKeyDown as (event: unknown) => void)({ key: 'Enter', preventDefault });
    (cyber.props.onKeyDown as (event: unknown) => void)({ key: ' ', preventDefault });
    (cyber.props.onKeyDown as (event: unknown) => void)({ key: 'a', preventDefault });
    expect(props.onSelectPalette).toHaveBeenCalledTimes(3);
    expect(props.onSelectPalette).toHaveBeenCalledWith('cyber');
    expect(preventDefault).toHaveBeenCalledTimes(2);
  });

  it('点风格卡 → onSelectTheme；停用提示里的按钮 = 选液态玻璃', () => {
    const props = viewProps({ enabled: false });
    (themeRadio(props, 'standard').props.onClick as () => void)();
    expect(props.onSelectTheme).toHaveBeenCalledWith('standard');
    const alert = collect(AppearancePanelView(props), (element) => element.type === Alert && element.props.type === 'warning')[0]!;
    ((alert.props.action as ReactElement<{ onClick: () => void }>).props.onClick)();
    expect(props.onSelectTheme).toHaveBeenLastCalledWith('glass');
  });

  it('只读或写入在路上：点击与键盘都不触发', () => {
    for (const overrides of [{ paletteLock: '/b.json', styleLock: '/a.json' }, { pending: { kind: 'theme' as const, value: 'standard' as const } }]) {
      const props = viewProps(overrides);
      (paletteRadio(props, 'rose').props.onClick as () => void)();
      (paletteRadio(props, 'rose').props.onKeyDown as (event: unknown) => void)({ key: 'Enter', preventDefault: () => {} });
      (themeRadio(props, 'standard').props.onClick as () => void)();
      expect(paletteRadio(props, 'rose').props.tabIndex).toBe(-1);
      expect(props.onSelectPalette).not.toHaveBeenCalled();
      expect(props.onSelectTheme).not.toHaveBeenCalled();
    }
  });
});

// ─── 文案 ────────────────────────────────────────────────────────────────

describe('外观文案（六语）', () => {
  it('每种语言都覆盖全部配色方案：名称与一句话非空、名称不重复，没有多余方案', () => {
    const ids = PALETTES.map((palette) => palette.id).sort();
    expect(ids).toEqual([...IDS].sort());
    for (const locale of LOCALES) {
      const text = getMessages(locale).settings.appearance;
      expect(Object.keys(text.palettes).sort(), locale).toEqual(ids);
      const names = Object.values(text.palettes).map((entry) => entry.name);
      expect(new Set(names).size, locale).toBe(names.length);
      for (const [id, entry] of Object.entries(text.palettes)) {
        expect(entry.name.trim() !== '' && entry.description.trim() !== '', `${locale}.${id}`).toBe(true);
      }
      expect(text.paletteAria('X', [text.darkBadge, text.gradientBadge])).toContain(text.darkBadge);
    }
  });

  it('非中文语言的外观文案里没有中文（日文除外按假名 / 汉字混排，不查）', () => {
    for (const locale of ['en', 'fr', 'pt-BR', 'ru', 'ko'] as const) {
      const text = getMessages(locale).settings;
      const strings = JSON.stringify({ appearance: text.appearance, section: text.sections.appearance, special: text.special.appearance });
      expect(strings, locale).not.toMatch(/[一-鿿]/);
    }
  });

  it('基准语言：默认值、资源代价、两档都生效、切换会刷新都写明；右栏说明写清配色与只读规则', () => {
    expect(zh.styleIntro).toContain('液态玻璃（默认）：观感更好，占用更多 GPU / 电量');
    expect(zh.styleIntro).toContain('关闭后回到标准界面，资源占用更低');
    expect(zh.paletteIntro).toBe('对液态玻璃和标准界面都生效；切换后界面会刷新');
    const special = getMessages('zh-CN').settings.special.appearance.description;
    expect(special).toContain('9 套配色');
    expect(special).toContain('appearance.palette');
    expect(special).not.toMatch(/模拟|mock/i);
  });
});

// ─── 透明度区 ─────────────────────────────────────────────────────────────

const transparencyOf = (overrides: Partial<AppearanceViewInputs> = {}) => buildAppearanceViewModel(inputs(overrides)).transparency!;
const slider = (props: AppearancePanelViewProps) => collect(AppearancePanelView(props), (element) => element.type === Slider)[0];
const resetButton = (props: AppearancePanelViewProps) =>
  collect(AppearancePanelView(props), (element) => element.type === Button && String(element.props.className ?? '').includes('cpm-appearance-transparency-reset'))[0];
const TCTX: TransparencyActionContext = { availability: 'on', locked: false, busy: false };

describe('透明度 · 视图数据', () => {
  it('默认：50（默认值）、可调、浏览器里的说明（没有桌面可透）；原生材质换成「桌面透出」的说明', () => {
    expect(transparencyOf()).toEqual({ value: 50, defaultValue: 50, availability: 'on', hint: zh.transparencyHintCss });
    expect(transparencyOf({ resolved: { ...RESOLVED, material: 'native', nativeMaterial: 'liquid-glass' } }).hint).toBe(zh.transparencyHintNative);
    expect(zh.transparencyHintNative).toMatch(/难读/);
    expect(zh.transparencyHintCss).toMatch(/没有桌面/);
  });

  it('取值：解析结果（含拖动中的乐观值）> 配置 > 默认；配置里的越界值夹紧、非数值不认', () => {
    expect(transparencyOf({ resolved: { ...RESOLVED, transparency: 73 }, descriptor: descriptor({ theme: 'glass', transparency: 40 }) }).value).toBe(73);
    expect(transparencyOf({ descriptor: descriptor({ theme: 'glass', transparency: 40 }) }).value).toBe(40);
    expect(readAppearanceConfig(descriptor({ transparency: 150 }))?.transparency).toBe(100);
    expect(readAppearanceConfig(descriptor({ transparency: 'high' }))?.transparency).toBeUndefined();
    expect(readAppearanceConfig(descriptor({ theme: 'glass' }))?.transparency).toBeUndefined();
  });

  it('标准档 / 模块停用 → standard；选了液态玻璃但系统减少透明度 → reduced；配置文件写了透明度 → 只读并指明文件', () => {
    expect(transparencyOf({ descriptor: descriptor({ theme: 'standard' }) }).availability).toBe('standard');
    expect(transparencyOf({ descriptor: descriptor({ theme: 'glass', enabled: false }) }).availability).toBe('standard');
    expect(transparencyOf({ resolved: { ...RESOLVED, theme: 'standard', reducedTransparency: true } }).availability).toBe('reduced');
    expect(transparencyOf({ resolved: { ...RESOLVED, reducedTransparency: true }, descriptor: descriptor({ theme: 'standard' }) }).availability).toBe('standard');
    const locked = transparencyOf({ descriptor: descriptor({ theme: 'glass', transparency: 80 }, { transparency: '/etc/cpm.json' }) });
    expect(locked.value).toBe(80);
    expect(locked.lock).toContain('/etc/cpm.json');
    expect(locked.lock).toContain('「透明度」');
    // 另两区不受透明度锁定影响
    const view = buildAppearanceViewModel(inputs({ descriptor: descriptor({ theme: 'glass', transparency: 80 }, { transparency: '/etc/cpm.json' }) }));
    expect(view.styleLock).toBeUndefined();
    expect(view.paletteLock).toBeUndefined();
  });

  it('describeTransparency 直接调用：老调用方没传 transparency 时按配置 / 默认', () => {
    const base = { selectedTheme: 'glass' as const, enabled: true, lock: undefined, text: zh };
    expect(describeTransparency({ ...base, resolved: { material: 'css', reducedTransparency: false }, configValue: undefined }).value).toBe(50);
    expect(describeTransparency({ ...base, resolved: { material: 'css', reducedTransparency: false }, configValue: 12 }).value).toBe(12);
    expect(describeTransparency({ ...base, resolved: { material: 'css', reducedTransparency: false, transparency: 250 }, configValue: 12 }).value).toBe(100);
  });
});

describe('透明度 · 动作', () => {
  it('可调时 → setTransparency(值)；不可调 / 只读 / 风格配色写入在路上时不动', () => {
    const setTransparency = vi.fn(async () => {});
    const onError = vi.fn();
    chooseTransparency(TCTX, { setTransparency, onError }, 80);
    expect(setTransparency).toHaveBeenCalledWith(80);
    for (const context of [{ ...TCTX, availability: 'standard' as const }, { ...TCTX, availability: 'reduced' as const }, { ...TCTX, locked: true }, { ...TCTX, busy: true }]) {
      const idle = vi.fn(async () => {});
      chooseTransparency(context, { setTransparency: idle, onError }, 30);
      expect(idle).not.toHaveBeenCalled();
    }
    // deps 没给 setTransparency（手写 deps 的老调用方）：什么都不做
    expect(() => chooseTransparency(TCTX, { onError }, 30)).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('写入失败：同一次防抖写入（同一个 Promise）只报一次错；下一次写入再失败再报', async () => {
    const failure = new Error('「透明度」由配置文件 /x.json 提供');
    const first = Promise.reject(failure);
    const onError = vi.fn();
    const setTransparency = vi.fn(() => first);
    chooseTransparency(TCTX, { setTransparency, onError }, 70);
    chooseTransparency(TCTX, { setTransparency, onError }, 71);
    chooseTransparency(TCTX, { setTransparency, onError }, 72);
    await Promise.resolve();
    await Promise.resolve();
    expect(setTransparency).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);
    const second = Promise.reject(new Error('again'));
    chooseTransparency(TCTX, { setTransparency: () => second, onError }, 73);
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(2);
    expect(describeSaveError(failure, zh)).toContain('/x.json');
  });

  it('容器的写入实现：透明度走 theme/appearance 的 setTransparency', () => {
    const deps = createAppearanceDeps({ onPending: vi.fn(), onError: vi.fn() });
    chooseTransparency(TCTX, deps, 64);
    expect(appearanceModule.setTransparency).toHaveBeenCalledWith(64);
  });
});

describe('透明度 · 视图', () => {
  it('默认：区块在风格与配色之间，50（默认）、两端「更实 / 更通透」，恢复默认不显示且没有 disabled 按钮', () => {
    const html = renderToStaticMarkup(<AppearancePanelView {...viewProps()} />);
    expect(html).toContain('data-section="transparency" data-availability="on"');
    expect(html.indexOf('data-section="style"')).toBeLessThan(html.indexOf('data-section="transparency"'));
    expect(html.indexOf('data-section="transparency"')).toBeLessThan(html.indexOf('data-section="palette"'));
    for (const piece of [zh.transparencyTitle, zh.transparencyLess, zh.transparencyMore, zh.transparencyValue(50, true), zh.transparencyHintCss]) expect(html).toContain(piece);
    expect(html).toMatch(/role="slider"[^>]*aria-valuenow="50"[^>]*aria-disabled="false"[^>]*aria-label="透明度"/);
    expect(html).toMatch(/<button aria-hidden="true" tabindex="-1"[^>]*cpm-appearance-transparency-reset" style="visibility:hidden">/);
    expect(html).not.toContain('disabled=""');
  });

  it('非默认值：显示数值，恢复默认可点；标准档 / 减少透明度灰掉并说明；配置文件锁定只读并指明文件', () => {
    const moved = renderToStaticMarkup(<AppearancePanelView {...viewProps({ transparency: { ...transparencyOf(), value: 73 } })} />);
    expect(moved).toContain(`>${zh.transparencyValue(73, false)}</b>`);
    expect(moved).not.toMatch(/cpm-appearance-transparency-reset"[^>]*visibility:hidden/);
    const standard = renderToStaticMarkup(<AppearancePanelView {...viewProps({ transparency: { ...transparencyOf(), availability: 'standard' } })} />);
    expect(standard).toContain(zh.transparencyStandard);
    expect(standard).toMatch(/role="slider"[^>]*aria-disabled="true"/);
    const reduced = renderToStaticMarkup(<AppearancePanelView {...viewProps({ transparency: { ...transparencyOf(), availability: 'reduced' } })} />);
    expect(reduced).toContain(zh.transparencyReduced);
    expect(reduced).toMatch(/role="slider"[^>]*aria-disabled="true"/);
    const locked = renderToStaticMarkup(<AppearancePanelView {...viewProps({ transparency: { ...transparencyOf(), value: 80, lock: '「透明度」由 /t.json 提供' } })} />);
    expect(locked).toContain('/t.json');
    expect(locked).toContain(zh.readonly);
    expect(locked).toMatch(/role="slider"[^>]*aria-disabled="true"/);
    const none = renderToStaticMarkup(<AppearancePanelView {...viewProps({ transparency: undefined })} />);
    expect(none).not.toContain('data-section="transparency"');
  });

  it('六语：每种语言的透明度文案齐全，非中文语言里没有中文；数值文案带「默认」标记', () => {
    for (const locale of LOCALES) {
      const text = getMessages(locale).settings.appearance;
      for (const key of ['transparencyTitle', 'transparencyLess', 'transparencyMore', 'transparencyReset', 'transparencyAria', 'transparencyHintNative', 'transparencyHintCss', 'transparencyStandard', 'transparencyReduced'] as const) {
        expect(text[key].trim() !== '', `${locale}.${key}`).toBe(true);
      }
      expect(text.transparencyValue(73, false)).toBe('73');
      expect(text.transparencyValue(50, true)).not.toBe('50');
      expect(text.transparencyHintNative, locale).not.toBe(text.transparencyHintCss);
    }
    const english = renderToStaticMarkup(<AppearancePanelView {...viewProps({ text: en, transparency: { ...transparencyOf({ text: en }), availability: 'reduced', lock: 'locked by /t.json' } })} />);
    expect(english).not.toMatch(CJK);
    expect(english).toContain(en.transparencyReduced.replace(/"/g, '&quot;'));
  });

  it('拖滑杆 / 点恢复默认 → onChangeTransparency(值)', () => {
    const onChangeTransparency = vi.fn();
    const props = viewProps({ transparency: { ...transparencyOf(), value: 73 }, onChangeTransparency });
    (slider(props)!.props.onChange as (value: number) => void)(88);
    expect(onChangeTransparency).toHaveBeenLastCalledWith(88);
    (resetButton(props)!.props.onClick as () => void)();
    expect(onChangeTransparency).toHaveBeenLastCalledWith(50);
    expect(slider(props)!.props.disabled).toBe(false);
    expect(slider(viewProps({ pending: { kind: 'theme', value: 'standard' } }))!.props.disabled).toBe(true);
  });

  it('视图没接 onChangeTransparency（引导页直接复用视图）：自己走 setTransparency；不可调时不动', () => {
    const props = viewProps();
    delete (props as Partial<AppearancePanelViewProps>).onChangeTransparency;
    (slider(props)!.props.onChange as (value: number) => void)(66);
    expect(appearanceModule.setTransparency).toHaveBeenCalledWith(66);
    vi.mocked(appearanceModule.setTransparency).mockClear();
    const standard = viewProps({ transparency: { ...transparencyOf(), availability: 'standard' } });
    (slider(standard)!.props.onChange as (value: number) => void)(20);
    expect(appearanceModule.setTransparency).not.toHaveBeenCalled();
  });
});

// ─── 行形态（设置弹窗「外观」组）：一行显示、名称在前、长说明进右侧解释面板 ─────────────────────

/** 收集元素树里匹配的元素（AppearanceRowsView 自己无 hooks，可直接调用；SettingRow 的 label / meta / control 插槽也要进去找）。 */
function collectDeep(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean, out: Array<ReactElement<Record<string, unknown>>> = []): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) collectDeep(child as ReactNode, match, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as ReactElement<Record<string, unknown>>;
  if (match(element)) out.push(element);
  collectDeep(element.props.children as ReactNode, match, out);
  for (const slot of ['label', 'meta', 'control']) {
    if (isValidElement(element.props[slot]) || Array.isArray(element.props[slot])) collectDeep(element.props[slot] as ReactNode, match, out);
  }
  return out;
}
const rowsHtml = (overrides: Partial<AppearancePanelViewProps> = {}): string => renderToStaticMarkup(<AppearanceRowsView {...viewProps(overrides)} />);
/** Segmented 里选中的那一项的文字。 */
function selectedSegment(html: string): string {
  const at = html.indexOf('ant-segmented-item-selected');
  expect(at).toBeGreaterThan(-1);
  const segment = html.slice(at, html.indexOf('</label>', at));
  return /title="([^"]*)"/.exec(segment)?.[1] ?? '';
}

describe('AppearanceRowsView 静态渲染', () => {
  it('默认：风格 / 透明度 / 配色三行（data-key 与配置键同名），名称在控件之前；没有「应用外观设置」行；长说明不在行里；Segmented 选中液态玻璃；9 个色块、海盐蓝选中', () => {
    const html = rowsHtml();
    for (const key of ['theme', 'transparency', 'palette']) expect(html).toContain(`data-key="${key}"`);
    expect(html).not.toContain('data-key="enabled"');
    expect(html).toContain('cpm-appearance-rows');
    expect(html.indexOf('>界面风格<')).toBeLessThan(html.indexOf('ant-segmented'));
    expect(html.indexOf('>配色<')).toBeLessThan(html.indexOf('cpm-appearance-swatches'));
    for (const text of [zh.styleIntro, zh.paletteIntro, zh.noteMaterial, zh.transparencyHintCss, zh.palettes.ocean.description]) expect(html).not.toContain(text);
    expect(selectedSegment(html)).toBe(zh.glassTitle);
    for (const id of IDS) expect(html).toContain(`data-palette="${id}"`);
    expect(html).toMatch(/aria-checked="true"[^>]*data-palette="ocean"/);
    expect(count(html, 'aria-checked="true"')).toBe(1);
    expect(html).toMatch(/role="slider"[^>]*aria-valuenow="50"/);
    expect(html).not.toContain('ant-segmented-disabled');
    expect(html).not.toContain('aria-disabled="true"');
    // 卡片形态才有的东西不出现：迷你预览、配色卡、备注列表
    expect(html).not.toContain('cpm-appearance-preview');
    expect(html).not.toContain('cpm-palette-card');
    expect(html).not.toContain('cpm-appearance-notes');
  });

  it('标准档：透明度行不出现；选中项是标准', () => {
    const html = rowsHtml({ selectedTheme: 'standard', transparency: { ...transparencyOf(), availability: 'standard' } });
    expect(html).not.toContain('data-key="transparency"');
    expect(selectedSegment(html)).toBe(zh.standardTitle);
    expect(transparencyRowVisible(undefined)).toBe(false);
    expect(transparencyRowVisible({ ...transparencyOf(), availability: 'standard' })).toBe(false);
    expect(transparencyRowVisible({ ...transparencyOf(), availability: 'reduced' })).toBe(true);
  });

  it('「应用外观设置」关闭：多一行带状态词 +「启用并切到液态玻璃」，风格选中标准；配置文件锁定时没有按钮、名称旁有锁', () => {
    const off = rowsHtml({ enabled: false });
    expect(off).toContain('data-key="enabled"');
    expect(off).toContain(zh.enabledTitle);
    expect(off).toContain(zh.enabledOff);
    expect(off).toContain(zh.reenable);
    expect(off).not.toContain(zh.disabled);
    expect(selectedSegment(off)).toBe(zh.standardTitle);
    const offLocked = rowsHtml({ enabled: false, styleLock: '「界面风格」由 /c.json 提供' });
    expect(offLocked).not.toContain(zh.reenable);
    expect(offLocked).toContain('aria-label="「界面风格」由 /c.json 提供"');
    expect(offLocked).toContain('ant-segmented-disabled');
  });

  it('只读 / 写入在路上：色块与 Segmented 禁用、写的那块转圈；减少透明度在名称旁给警告图标', () => {
    const locked = rowsHtml({ paletteLock: '「配色」由 /b.json 提供', styleLock: '「界面风格」由 /a.json 提供' });
    expect(count(locked, 'aria-disabled="true"')).toBe(9);
    expect(locked).toContain('ant-segmented-disabled');
    expect(locked).toContain('/a.json');
    expect(locked).toContain('/b.json');
    const pending = rowsHtml({ pending: { kind: 'palette', value: 'mint' } });
    expect(pending).toMatch(/aria-busy="true"[^>]*data-palette="mint"/);
    // 9 个色块 + 透明度滑杆（页面马上重载，拖了也白拖）
    expect(count(pending, 'aria-disabled="true"')).toBe(10);
    const reduced = rowsHtml({ reducedWhileGlass: true });
    expect(reduced).toContain('anticon-exclamation-circle');
    expect(reduced).toContain(`aria-label="${zh.reducedTransparency.replace(/"/g, '&quot;')}"`);
    expect(reduced).not.toContain('ant-alert');
  });

  it('英文：整块没有中文串味', () => {
    const english = renderToStaticMarkup(<AppearanceRowsView {...viewProps({ text: en, enabled: false, reducedWhileGlass: true })} />);
    expect(english).not.toMatch(CJK);
    expect(english).toContain(en.enabledTitle);
    expect(english).toContain('Sea Salt Blue');
  });
});

describe('AppearanceRowsView 解释面板内容（纯函数）', () => {
  it('styleRowHelp：说明 + 两条备注 + 减少透明度 / 只读；meta 一条「当前效果」把效果 / 本机材质 / 按钮画法拼在一起', () => {
    const base = buildAppearanceViewModel(inputs());
    const help = styleRowHelp(base, zh);
    expect(help.text).toBe([zh.styleIntro, zh.noteMaterial, zh.noteReduced].join('\n'));
    expect(help.meta).toEqual([{ label: zh.effectLabel, value: `${zh.effectCss} · ${zh.buttonsCss}` }]);
    const more = styleRowHelp({ ...base, reducedWhileGlass: true, styleLock: 'LOCK', capability: '本机支持 X' }, zh);
    expect(more.text.split('\n')).toEqual([zh.styleIntro, zh.noteMaterial, zh.noteReduced, zh.reducedTransparency, 'LOCK']);
    expect(more.meta![0]!.value).toBe(`${zh.effectCss} · 本机支持 X · ${zh.buttonsCss}`);
  });
  it('transparencyRowHelp / paletteRowHelp / paletteSwatchHelp', () => {
    expect(transparencyRowHelp(transparencyOf(), zh)).toBe(zh.transparencyHintCss);
    expect(transparencyRowHelp({ ...transparencyOf(), availability: 'reduced', lock: 'L' }, zh)).toBe(`${zh.transparencyHintCss}\n${zh.transparencyReduced}\nL`);
    expect(paletteRowHelp({ paletteLock: undefined }, zh)).toBe(zh.paletteIntro);
    expect(paletteRowHelp({ paletteLock: 'L' }, zh)).toBe(`${zh.paletteIntro}\nL`);
    const cards = buildPaletteCards(PALETTES, zh, DEFAULT_PALETTE_ID);
    expect(paletteSwatchHelp(cards.find((card) => card.id === 'ocean')!, zh)).toEqual({ title: '海盐蓝', text: `${zh.palettes.ocean.description}\n${zh.defaultBadge}` });
    expect(paletteSwatchHelp(cards.find((card) => card.id === 'cyber')!, zh)).toEqual({ title: '霓虹', text: `${zh.palettes.cyber.description}\n${zh.darkBadge} · ${zh.gradientBadge}` });
    expect(paletteSwatchHelp(cards.find((card) => card.id === 'terracotta')!, zh)).toEqual({ title: '陶土', text: zh.palettes.terracotta.description });
  });
});

describe('AppearanceRowsView 交互（元素树）', () => {
  it('Segmented onChange → onSelectTheme；色块组 onSelect → onSelectPalette；透明度控件 onChange → onChangeTransparency', () => {
    const onChangeTransparency = vi.fn();
    const props = viewProps({ onChangeTransparency });
    const tree = AppearanceRowsView(props);
    const segmented = collectDeep(tree, (element) => element.type === Segmented)[0]!;
    (segmented.props.onChange as (value: string) => void)('standard');
    expect(props.onSelectTheme).toHaveBeenCalledWith('standard');
    const swatches = collectDeep(tree, (element) => element.type === PaletteSwatches)[0]!;
    (swatches.props.onSelect as (id: string) => void)('cyber');
    expect(props.onSelectPalette).toHaveBeenCalledWith('cyber');
    expect(swatches.props.selected).toBe('ocean');
    expect(swatches.props.disabled).toBe(false);
    const transparency = collectDeep(tree, (element) => element.type === TransparencyControl)[0]!;
    (transparency.props.onChange as (value: number) => void)(88);
    expect(onChangeTransparency).toHaveBeenCalledWith(88);
  });

  it('只读 / 写入在路上：Segmented 与色块组 disabled；视图没接 onChangeTransparency 时自己走 setTransparency', () => {
    const locked = AppearanceRowsView(viewProps({ paletteLock: '/b.json', styleLock: '/a.json' }));
    expect(collectDeep(locked, (element) => element.type === Segmented)[0]!.props.disabled).toBe(true);
    expect(collectDeep(locked, (element) => element.type === PaletteSwatches)[0]!.props.disabled).toBe(true);
    const pending = AppearanceRowsView(viewProps({ pending: { kind: 'theme', value: 'standard' } }));
    expect(collectDeep(pending, (element) => element.type === PaletteSwatches)[0]!.props.disabled).toBe(true);
    const props = viewProps();
    delete (props as Partial<AppearancePanelViewProps>).onChangeTransparency;
    const control = collectDeep(AppearanceRowsView(props), (element) => element.type === TransparencyControl)[0]!;
    (control.props.onChange as (value: number) => void)(66);
    expect(appearanceModule.setTransparency).toHaveBeenCalledWith(66);
  });
});
