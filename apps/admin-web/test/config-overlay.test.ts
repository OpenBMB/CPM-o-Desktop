/**
 * 配置注册表文案覆盖层校验：六种语言的 namespaces / fields 键必须与注册表一致（对照 docs/config.example.json 全量键；
 * 三个锁定项不在 example.json 里、但设置页会渲染，允许集合额外并入 docs/config-reference.md 中 tier=锁定 的键），
 * en 的 label / help 全量非空，其余语言 label 全量非空，任何语言不得出现多余键（防拼错）；再验 localizeDescriptor 的替换 / 回落语义。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getConfigOverlay, localizeDescriptor, type ConfigOverlay } from '../src/i18n/config';
import type { ConfigNamespaceDescriptor } from '../src/types/api';

const DOCS = path.resolve(__dirname, '../../../docs');

/** config.example.json：全量 namespace 与 namespace.key（根上 $ 开头的说明项忽略）。 */
function readExampleKeys(): { namespaces: Set<string>; keys: Set<string> } {
  const raw = JSON.parse(fs.readFileSync(path.join(DOCS, 'config.example.json'), 'utf8')) as Record<string, unknown>;
  const namespaces = new Set<string>();
  const keys = new Set<string>();
  for (const [namespace, value] of Object.entries(raw)) {
    if (namespace.startsWith('$') || typeof value !== 'object' || value === null) continue;
    namespaces.add(namespace);
    for (const key of Object.keys(value as Record<string, unknown>)) keys.add(`${namespace}.${key}`);
  }
  return { namespaces, keys };
}

/** config-reference.md：表格行里 tier=锁定 的键（example.json 不含锁定项，但注册表 / 设置页有）。 */
function readLockedKeys(): Set<string> {
  const lines = fs.readFileSync(path.join(DOCS, 'config-reference.md'), 'utf8').split('\n');
  const locked = new Set<string>();
  let namespace: string | undefined;
  for (const line of lines) {
    const heading = /^## `([^`]+)`\s*$/.exec(line);
    if (heading) {
      namespace = heading[1];
      continue;
    }
    const row = /^\| `([^`]+)` \| [^|]+ \| .+? \| (常用|高级|锁定) \| /.exec(line);
    if (row && namespace !== undefined && row[2] === '锁定') locked.add(`${namespace}.${row[1]}`);
  }
  return locked;
}

/** config-reference.md 里的 namespace 标题（与 example.json 同源于注册表，二者数量必须一致——不硬编码个数）。 */
function readReferenceNamespaces(): Set<string> {
  const namespaces = new Set<string>();
  for (const line of fs.readFileSync(path.join(DOCS, 'config-reference.md'), 'utf8').split('\n')) {
    const heading = /^## `([^`]+)`\s*$/.exec(line);
    if (heading) namespaces.add(heading[1]!);
  }
  return namespaces;
}

const example = readExampleKeys();
const lockedKeys = readLockedKeys();
const referenceNamespaces = readReferenceNamespaces();
const allowedKeys = new Set([...example.keys, ...lockedKeys]);
/**
 * 覆盖层按「合并后」取（config/<locale>.ts 的通用条目 + config/internal/*.ts 里自带插件的条目）：
 * 装了自带插件时它的 namespace 也在注册表里，所以键集合必须按合并后的那一份比对，
 * 否则「插件自带的条目搬进内部模块」会被这里误判成缺键。
 */
function overlayOf(locale: 'en' | 'fr' | 'pt-BR' | 'ru' | 'ja' | 'ko'): ConfigOverlay {
  const overlay = getConfigOverlay(locale);
  if (overlay === undefined) throw new Error(`没有 ${locale} 覆盖层`);
  return overlay;
}

const en = overlayOf('en');
const LABEL_ONLY: Record<string, ConfigOverlay> = { fr: overlayOf('fr'), 'pt-BR': overlayOf('pt-BR'), ru: overlayOf('ru'), ja: overlayOf('ja'), ko: overlayOf('ko') };
const CJK = /[一-鿿]/;

describe('config overlay coverage', () => {
  it('数据源自检：namespace 数以注册表生成的参考文档为准（example.json 与 config-reference.md 同源一致，含 appearance / brain-router / pet / speakerLock / rotation / foreground-memory / foreground-archive / evalBridge / evalServe）、全量键，锁定项只在参考文档里', () => {
    expect(example.namespaces.size).toBeGreaterThanOrEqual(32);
    expect([...example.namespaces].sort()).toEqual([...referenceNamespaces].sort());
    for (const namespace of ['evalBridge', 'evalServe', 'interaction', 'rotation', 'foreground-memory', 'foreground-archive']) expect(example.namespaces.has(namespace), namespace).toBe(true);
    expect(example.keys.size).toBeGreaterThan(100);
    expect(lockedKeys.size).toBeGreaterThan(0);
    for (const key of lockedKeys) expect(example.keys.has(key), `${key} 应只出现在参考文档`).toBe(false);
  });

  it('en：namespaces 覆盖全部 namespace 且 label / description 非空', () => {
    for (const namespace of example.namespaces) {
      const text = en.namespaces[namespace];
      expect(text, namespace).toBeDefined();
      expect(text?.label.trim() !== '', namespace).toBe(true);
      expect(typeof text?.description === 'string' && text.description.trim() !== '', namespace).toBe(true);
      expect(text?.label, namespace).not.toMatch(CJK);
    }
  });

  it('en：fields 覆盖全部键（含锁定项）且 label / help 非空', () => {
    for (const key of allowedKeys) {
      const text = en.fields[key];
      expect(text, key).toBeDefined();
      expect(text?.label.trim() !== '', key).toBe(true);
      expect(typeof text?.help === 'string' && text.help.trim() !== '', key).toBe(true);
      expect(text?.label, key).not.toMatch(CJK);
    }
  });

  for (const [name, overlay] of Object.entries(LABEL_ONLY)) {
    it(`${name}：namespaces 与 fields 覆盖全部键且 label 非空（description 非空）`, () => {
      for (const namespace of example.namespaces) {
        const text = overlay.namespaces[namespace];
        expect(text, namespace).toBeDefined();
        expect(text?.label.trim() !== '', namespace).toBe(true);
        expect(typeof text?.description === 'string' && text.description.trim() !== '', namespace).toBe(true);
      }
      for (const key of allowedKeys) {
        const text = overlay.fields[key];
        expect(text, key).toBeDefined();
        expect(text?.label.trim() !== '', key).toBe(true);
      }
    });
  }

  /**
   * 链路追踪导出（OTel）的覆盖层文案不得写死收集器地址，也不得声称「默认开 / 发往某个现成的收集器」。
   *
   * 为什么要专门钉：中文源（packages/core/src/plugins/otel/index.ts 的 uiHints）早就改成「默认关闭、
   * 不内置收集器地址」，而覆盖层是**同一事实的另外五种写法**——2026-12-21 盘点时这五份还停在旧行为
   * （「On by default」「the team's Tempo」），于是非中文用户在设置页看到的说法与真实默认值相反。
   * packages/core/test/otel-defaults.test.ts 只扫中文源，扫不到这里（§20.1「同一事实的不同写法要一次收齐」）。
   */
  it('otel：六种语言的覆盖层都不写死收集器地址 / IP，也不说「默认开」', () => {
    // 占位符（https://your-collector:4318 之类）没有点号 TLD，不该命中；与 otel-defaults.test.ts 同一对判据
    const hostlike = /https?:\/\/[a-z0-9.-]*\.[a-z]{2,}/i;
    const ipv4 = /\d{1,3}(\.\d{1,3}){3}/;
    // 「默认开」在七个语种里的说法：这条用例随语种表一起维护，新增语言要补。
    // fr 的 `(?<!dés)` 不能省——「Désactivé par défaut」（默认关，正是我们要的说法）里套着「activé par défaut」，
    // 不排掉就会把正确文案判成红（§15「判据过宽误伤时改判据」）。pt-BR 的 `(?<!des)` 同理（「Desativado por padrão」）。
    const onByDefault = [/on by default/i, /(?<!dés)activé par défaut/i, /(?<!des)ativad[oa] por padrão/i, /既定ではオン/, /기본 켜짐/, /по умолчанию включ/i, /默认开/];
    for (const [name, overlay] of Object.entries({ en, ...LABEL_ONLY })) {
      const texts = [
        overlay.namespaces.otel?.label,
        overlay.namespaces.otel?.description,
        ...Object.entries(overlay.fields)
          .filter(([key]) => key.startsWith('otel.'))
          .flatMap(([, text]) => [text.label, text.help]),
      ].filter((text): text is string => typeof text === 'string');
      expect(texts.length, `${name} 没有任何 otel 文案？`).toBeGreaterThan(0);
      for (const text of texts) {
        expect(hostlike.test(text), `${name}: ${text}`).toBe(false);
        expect(ipv4.test(text), `${name}: ${text}`).toBe(false);
        for (const pattern of onByDefault) expect(pattern.test(text), `${name}: ${text}`).toBe(false);
      }
    }
  });

  it('任何语言都不存在 example.json（+ 锁定项）之外的多余键', () => {
    for (const [name, overlay] of Object.entries({ en, ...LABEL_ONLY })) {
      const extraNamespaces = Object.keys(overlay.namespaces).filter((namespace) => !example.namespaces.has(namespace));
      const extraFields = Object.keys(overlay.fields).filter((key) => !allowedKeys.has(key));
      expect(extraNamespaces, `${name} namespaces`).toEqual([]);
      expect(extraFields, `${name} fields`).toEqual([]);
    }
  });
});

function makeDescriptor(): ConfigNamespaceDescriptor {
  return {
    namespace: 'brain',
    label: '任务模型（后台 Agent）',
    description: '任务模型（内部名 brain）：OpenAI-compatible 强文本模型 + ReAct 循环参数与 system prompt。',
    version: 3,
    fields: [
      {
        key: 'endpoint',
        kind: 'string',
        defaultValue: 'http://localhost:8000/v1',
        value: 'http://10.0.0.1:8000/v1',
        source: 'db',
        uiHint: { label: '模型端点', help: '基地址。', tier: 'common' },
      },
      {
        key: 'apiKey',
        kind: 'secret',
        defaultValue: '',
        value: { set: true, masked: 'sk-***abc' },
        uiHint: { label: 'API Key', help: '明文存本地 SQLite（单机库）。', tier: 'common', secret: true },
      },
    ],
  };
}

describe('localizeDescriptor', () => {
  it('zh-CN（原文语言）原样返回同一引用', () => {
    const descriptor = makeDescriptor();
    expect(localizeDescriptor(descriptor, 'zh-CN')).toBe(descriptor);
  });

  it('en：替换 namespace label / description 与字段 label / help；key / kind / value 不变', () => {
    const descriptor = makeDescriptor();
    const localized = localizeDescriptor(descriptor, 'en');
    expect(localized).not.toBe(descriptor);
    expect(localized.label).toBe(en.namespaces.brain?.label);
    expect(localized.description).toBe(en.namespaces.brain?.description);
    expect(localized.label).not.toMatch(CJK);

    const [endpoint, apiKey] = localized.fields;
    expect(endpoint?.uiHint.label).toBe(en.fields['brain.endpoint']?.label);
    expect(endpoint?.uiHint.help).toBe(en.fields['brain.endpoint']?.help);
    expect(endpoint?.uiHint.label).not.toMatch(CJK);
    expect(endpoint?.uiHint.help).not.toMatch(CJK);
    expect(apiKey?.uiHint.label).toBe(en.fields['brain.apiKey']?.label);
    expect(apiKey?.uiHint.help).toBe(en.fields['brain.apiKey']?.help);

    expect(localized.fields.map((field) => [field.key, field.kind, field.value, field.defaultValue, field.source, field.uiHint.tier, field.uiHint.secret])).toEqual(
      descriptor.fields.map((field) => [field.key, field.kind, field.value, field.defaultValue, field.source, field.uiHint.tier, field.uiHint.secret]),
    );
    expect(localized.namespace).toBe('brain');
    expect(localized.version).toBe(3);
    // 原对象未被就地改写
    expect(descriptor.fields[0]?.uiHint.label).toBe('模型端点');
    expect(descriptor.label).toBe('任务模型（后台 Agent）');
  });

  it('ja：label 是日文，help 回落英文', () => {
    const ja = overlayOf('ja');
    const localized = localizeDescriptor(makeDescriptor(), 'ja');
    expect(localized.label).toBe(ja.namespaces.brain?.label);
    expect(localized.label).toMatch(/[぀-ヿ一-鿿]/);
    const [endpoint, apiKey] = localized.fields;
    expect(endpoint?.uiHint.label).toBe(ja.fields['brain.endpoint']?.label);
    expect(endpoint?.uiHint.label).toMatch(/[぀-ヿ]/);
    expect(endpoint?.uiHint.help).toBe(en.fields['brain.endpoint']?.help);
    expect(apiKey?.uiHint.label).toBe(ja.fields['brain.apiKey']?.label);
    expect(apiKey?.uiHint.help).toBe(en.fields['brain.apiKey']?.help);
    expect(endpoint?.key).toBe('endpoint');
    expect(endpoint?.kind).toBe('string');
    expect(endpoint?.value).toBe('http://10.0.0.1:8000/v1');
  });
});
