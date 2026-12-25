/**
 * 对话页几处界面修整（手册截图时发现）：
 * - 授权 / 提问卡头部：右栏默认 384px 时标题不折成两行、「1 / 2」不竖着断开——标题与计数 nowrap，
 *   倒计时说明放不下时整段换到第二行（头部 flex-wrap + 弹性占位），而不是把标题挤折；
 * - 视频小窗来源角标（屏幕共享 / 摄像头 / 屏幕 + 摄像头）：深色半透明底 + 白字的小签，浅色画面里也读得出，与左侧状态角标同形；
 * - 语音栏 / 会话舱的电平微条：电平为 0 时槽里有静止刻度（不再是一块空灰胶囊）；有电平时填充条照旧从左铺开；
 * - 后台任务追加输入框的占位例句：中性的补充要求，不带人名（六语都查）；
 * - 进行中会话的名字（对话页头部 / 侧栏当前会话 / 会话舱同一口径 liveSessionName）：有标题用标题，否则「14:05 起的会话」。
 * 本仓前端测试没有 DOM：静态渲染（renderToStaticMarkup）读 store 初始状态，播种用 helpers/ssrStore.seedStore。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', hostname: '127.0.0.1', search: '' },
    localStorage,
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

import { PromptCard } from '../src/components/prompts/PromptCard';
import { VideoWindow } from '../src/components/chat/VideoWindow';
import { VU_REST_MARKS, VuMeter } from '../src/components/VuMeter';
import { formatClock, liveSessionName } from '../src/api/sessions';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { getMessages } from '../src/i18n/messages';
import { useLocaleStore } from '../src/i18n/locale';
import type { UserPrompt } from '../src/store/prompts';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const LOCALES = ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const;

/** 取带某个 class 的元素的内联 style（class / style 先后都认）。 */
function styleOf(html: string, className: string): string {
  const tag = new RegExp(`<[a-z]+[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`).exec(html)?.[0] ?? '';
  return /style="([^"]*)"/.exec(tag)?.[1] ?? '';
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('授权卡 / 提问卡头部', () => {
  const question: UserPrompt = {
    kind: 'question',
    id: 'prompt_q',
    taskId: 'task_1',
    sessionId: 'sess_1',
    createdAt: Date.now(),
    expiresAt: Date.now() + 100_000,
    question: '周三下午评审会定在哪个时段？',
    options: [{ value: 'a', label: '15:30–16:30' }],
    multiple: false,
    allowFreeText: true,
  };
  const authorize: UserPrompt = {
    kind: 'authorize',
    id: 'prompt_a',
    taskId: 'task_2',
    sessionId: 'sess_1',
    createdAt: Date.now(),
    expiresAt: Date.now() + 48_000,
    toolName: 'file_write',
    action: '执行 file_write：path=~/a.md',
    reason: '标准档：高风险工具先问你',
  };

  for (const prompt of [question, authorize]) {
    it(`${prompt.kind}：头部可换行，标题与「i / n」不折字，倒计时在弹性占位之后`, () => {
      const html = renderToStaticMarkup(<PromptCard prompt={prompt} index={1} total={2} />);
      const head = styleOf(html, 'cpm-prompt-head');
      expect(head).toContain('flex-wrap:wrap');
      // 计数：不折行、不被挤缩（以前 384px 时一字一行竖着断开）
      const counter = styleOf(html, 'cpm-prompt-counter');
      expect(counter).toContain('white-space:nowrap');
      expect(counter).toContain('flex-shrink:0');
      // 标题文字一行（极窄时省略号，不折成两行）
      const title = /class="cpm-prompt-title"[^>]*>.*?<span style="([^"]*)">/.exec(html)?.[1] ?? '';
      expect(title).toContain('white-space:nowrap');
      expect(title).toContain('text-overflow:ellipsis');
      expect(html).toContain(prompt.kind === 'authorize' ? zh.chat.promptCard.authorizeTitle : zh.chat.promptCard.questionTitle);
      // 倒计时说明排在弹性占位之后：放得下靠右，放不下整段落到第二行
      const spacer = html.indexOf('flex:1 0 0');
      expect(spacer).toBeGreaterThan(html.indexOf('cpm-prompt-counter'));
      expect(spacer).toBeLessThan(html.indexOf('cpm-prompt-countdown'));
      expect(styleOf(html, 'cpm-prompt-countdown')).toContain('min-width:0');
    });
  }

  it('只有一张卡时不出计数', () => {
    expect(renderToStaticMarkup(<PromptCard prompt={question} index={1} total={1} />)).not.toContain('cpm-prompt-counter');
  });
});

describe('视频小窗来源角标', () => {
  const ref = { current: null } as React.RefObject<HTMLDivElement>;
  const seedSession = (partial: Partial<InteractionSessionState>): void => seedStore(useInteractionSessionStore, partial);

  it('屏幕共享：角标有深色半透明底、白字、圆角与内边距（浅色画面里也读得出）', () => {
    seedSession({ status: 'connected', videoSource: 'screen', session: { type: 'session.state', active: true, muted: false, mediaMode: 'video' } as never });
    const html = renderToStaticMarkup(<VideoWindow containerRef={ref} />);
    const badge = styleOf(html, 'cpm-video-source-badge');
    expect(html).toContain(`>${zh.chat.videoWindow.screenShare}</span>`);
    expect(badge).toMatch(/background:rgba\(0,\s*0,\s*0,\s*0?\.\d+\)/);
    expect(badge).toContain('backdrop-filter:blur');
    expect(badge).toContain('border-radius:4px');
    expect(badge).toContain('padding:1px 6px');
    expect(badge).toMatch(/color:rgba\(255,\s*255,\s*255/);
  });

  it('摄像头 / 屏幕 + 摄像头来源用同一枚角标', () => {
    seedSession({ status: 'connected', videoSource: 'camera', session: { type: 'session.state', active: true, muted: false, mediaMode: 'video' } as never });
    const camera = renderToStaticMarkup(<VideoWindow containerRef={ref} />);
    expect(camera).toContain(`>${zh.chat.videoWindow.camera}</span>`);
    expect(styleOf(camera, 'cpm-video-source-badge')).toContain('backdrop-filter:blur');
  });
});

describe('电平微条的静止刻度', () => {
  it('restMarks：槽里垫刻度，电平 0 也看得出是电平表；填充条宽度照旧按电平', () => {
    const idle = renderToStaticMarkup(<VuMeter level={0} width={44} height={18} mutedCaption={null} restMarks />);
    expect(idle).toContain('cpm-vu-rest');
    expect(idle.match(/<i /g)?.length).toBe(VU_REST_MARKS);
    expect(idle).toContain('width:0%');
    expect(idle).toContain(`aria-label="${zh.audio.input.meterLabel}"`);

    const active = renderToStaticMarkup(<VuMeter level={0.45} width={44} height={18} mutedCaption={null} restMarks />);
    expect(active).toContain('width:45%');
    expect(active).toContain('aria-valuenow="45"');
  });

  it('不开 restMarks 的细条形态（设备面板 / 录音弹窗）不变：没有刻度', () => {
    expect(renderToStaticMarkup(<VuMeter level={0} height={6} mutedCaption={null} />)).not.toContain('cpm-vu-rest');
  });

  it('静音说明默认走文案库；null 不显示', () => {
    expect(renderToStaticMarkup(<VuMeter level={0} muted />)).toContain(zh.audio.input.meterMuted);
    expect(renderToStaticMarkup(<VuMeter level={0} muted mutedCaption={null} />)).not.toContain(zh.audio.input.meterMuted);
  });
});

describe('追加输入框的占位例句', () => {
  // 以前的例句「抄送一份给王老师」带人名（各语言里译作 Ms. Wang / Mme Wang / 王先生 / 왕 선생님 / преподавателю Ван）
  const PERSON = /王|老师|Wang|Ван|왕|선생님|先生|преподават|Mme|Ms\./;

  for (const locale of LOCALES) {
    it(`${locale}：任务卡 / 任务详情页共用的例句不带人名，已结束占位与按钮文字非空`, () => {
      const words = getMessages(locale).chat.taskCard;
      expect(words.appendPlaceholder).not.toMatch(PERSON);
      expect(words.appendClosed.trim()).not.toBe('');
      expect(words.appendSubmit.trim()).not.toBe('');
    });
  }
});

describe('进行中会话的名字（liveSessionName）', () => {
  const started = Date.now() - 5 * 60_000;
  const since = zh.shell.session.sessionSince(formatClock(started));

  it('有标题用标题；标题为空白时回落「14:05 起的会话」', () => {
    expect(liveSessionName({ title: '周三下午的产品评审会安排', startedAt: started }, zh)).toBe('周三下午的产品评审会安排');
    expect(liveSessionName({ title: '  ', startedAt: started }, zh)).toBe(since);
    expect(liveSessionName({ startedAt: started }, zh)).toBe(since);
  });

  it('既没标题也没开始时间 / 没有会话：回 undefined，交给调用方兜底（连接中 / 上一会话…）', () => {
    expect(liveSessionName({}, zh)).toBeUndefined();
    expect(liveSessionName(null, zh)).toBeUndefined();
    expect(liveSessionName(undefined, zh)).toBeUndefined();
  });
});
