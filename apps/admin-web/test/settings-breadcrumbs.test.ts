/**
 * 文案里写死的设置路径（「设置 › 分组 › 模块 › 字段」）必须用同一语言的真实标签拼：
 * 分组 = settings.sections.*.label，模块 = settings.namespaces.*（短名），字段 / 配置面 = 配置覆盖层标签（zh-CN 是注册表原文）。
 * 0.1.3 分组重排（连接 / 媒体 / 大脑 / 记忆 → 模型与端点 / 对话 / 任务与工具 / 数据与隐私）后旧路径与旧字段名残留过，这里把文案包里的几条固定路径钉住
 * （IA 1015 补：安装引导的重跑入口、记忆延续开关所在组；10-16 补：执行器 / 声纹锁并入「权限与安全」，权限说明改指「高级设置」与「命令执行」）；
 * 同时钉住它们依赖的分组归属（SETTINGS_SECTIONS），分组再调整时这里先红。
 */
import { describe, expect, it } from 'vitest';
import { SETTINGS_SECTIONS } from '../src/components/settings/settingsSections';
import { en as enConfig } from '../src/i18n/config/en';
import { fr as frConfig } from '../src/i18n/config/fr';
import { ja as jaConfig } from '../src/i18n/config/ja';
import { ko as koConfig } from '../src/i18n/config/ko';
import { ptBR as ptBRConfig } from '../src/i18n/config/pt-BR';
import { ru as ruConfig } from '../src/i18n/config/ru';
import type { ConfigOverlay } from '../src/i18n/config';
import { en } from '../src/i18n/messages/en';
import { fr } from '../src/i18n/messages/fr';
import { ja } from '../src/i18n/messages/ja';
import { ko } from '../src/i18n/messages/ko';
import { ptBR } from '../src/i18n/messages/pt-BR';
import { ru } from '../src/i18n/messages/ru';
import { zhCN, type Messages } from '../src/i18n/messages/zh-CN';

const PACKS: Record<string, Messages> = { 'zh-CN': zhCN, en, fr, 'pt-BR': ptBR, ja, ko, ru };
const OVERLAYS: Record<string, ConfigOverlay> = { en: enConfig, fr: frConfig, 'pt-BR': ptBRConfig, ja: jaConfig, ko: koConfig, ru: ruConfig };
/** zh-CN 没有覆盖层：配置面 / 字段标签是服务端注册表原文（core user-prompt 的 permission.label、brain 的 uiHints.apiAuthKey.label）。 */
const ZH_REGISTRY = { permission: '权限档位', 'brain.apiAuthKey': '对外 API 鉴权 Key' };
const SEP = ' › ';
/** 只比字形不比排印：覆盖层里有直撇号，文案包用弯撇号（fr）。 */
const plain = (text: string): string => text.replace(/’/g, "'");

describe('文案里的设置路径与分组结构一致', () => {
  it('路径依赖的分组归属：语音模型 / 任务模型 / 任务分派判定在「模型与端点」，执行器与声纹锁在「权限与安全」，会话切换在「对话」', () => {
    const sectionOf = (namespace: string): string | undefined => SETTINGS_SECTIONS.find((def) => def.namespaces.includes(namespace))?.key;
    expect(sectionOf('o5-adapter')).toBe('models');
    expect(sectionOf('brain')).toBe('models');
    expect(sectionOf('brain-router')).toBe('models');
    expect(sectionOf('executor')).toBe('permission');
    expect(sectionOf('speakerLock')).toBe('permission');
    expect(sectionOf('permission')).toBe('permission');
    expect(sectionOf('rotation')).toBe('conversation');
  });

  for (const [locale, m] of Object.entries(PACKS)) {
    const s = m.settings;
    const label = (key: 'permission' | 'brain.apiAuthKey'): string =>
      locale === 'zh-CN' ? ZH_REGISTRY[key] : key === 'permission' ? OVERLAYS[locale]!.namespaces.permission!.label : OVERLAYS[locale]!.fields[key]!.label;

    it(`${locale}：语音模型未配置提示 → 设置 › 模型与端点 › 前台语音模型（分区标题）`, () => {
      expect(m.shell.linkStatus.unconfiguredHint).toContain([s.page.title, s.sections.models.label, s.modelsPanel.voice.title].join(SEP));
    });

    it(`${locale}：权限说明 → 「权限档位」配置面的「高级设置」 + 同组下方的「命令执行」（旧「任务与工具 › 执行器」已不存在）`, () => {
      const description = plain(s.special.permission.description);
      expect(description).toContain(plain(label('permission')));
      expect(description).toContain(plain(s.compact.advancedTitle));
      expect(description).toContain(plain(s.namespaces.executor));
      expect(description).not.toContain(SEP);
      expect(s.sections).not.toHaveProperty('tasks');
    });

    it(`${locale}：对话组说明里点名的去处 = 系统提示词组名 / 自动化页名 / 权限与安全组名`, () => {
      const description = s.sections.conversation.description;
      expect(description).toContain(s.sections.prompts.label);
      expect(description).toContain(m.shell.nav.automation);
      expect(description).toContain(s.sections.permission.label);
    });

    it(`${locale}：安装引导的重跑入口 → 设置 › 关于与更新 › 重新运行安装引导 / 设置 › 模型与端点 › 运行引导（旧「设置 › 快速开始」与开始页就绪清单都已不存在）`, () => {
      expect(m.onboarding.welcome.body).toContain([s.page.title, s.sections.about.label, s.modal.about.rerunGuide].join(SEP));
      expect(m.onboarding.finish.note).toContain([s.page.title, s.sections.models.label, m.setup.checklist.runGuide].join(SEP));
      for (const text of [m.onboarding.welcome.body, m.onboarding.finish.note]) expect(text).not.toContain([s.page.title, s.special.setup.label].join(SEP));
      if (locale === 'zh-CN') expect(m.onboarding.finish.note).not.toContain('开始页');
      if (locale === 'en') expect(m.onboarding.finish.note).not.toMatch(/start page/i);
    });

    it(`${locale}：记忆延续未开启 → 设置 › 对话 › 会话切换与记忆（rotation 并在对话组，旧「会话与记忆」组已不存在）`, () => {
      expect(m.rotation.diag.disabled).toContain([s.page.title, s.sections.conversation.label, s.namespaces.rotation].join(SEP));
    });

    it(`${locale}：接口文档说明 → 模型与端点 › 任务模型 › 对外 API 鉴权 Key（字段名 = 表单里显示的标签）`, () => {
      expect(plain(s.diagPages.apiDocs.description)).toContain(plain([s.sections.models.label, s.namespaces.brain, label('brain.apiAuthKey')].join(SEP)));
    });
  }
});
