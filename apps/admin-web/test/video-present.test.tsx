/**
 * 放大演示（视频 / 共享屏幕）两条路：
 * - 桌面客户端：整窗原生全屏（独占一个 Space），三面界面壳收起来，窗口里只剩画面 + 黑边 + 右上角出口；
 * - 浏览器 / 老壳：退回页内演示层——铺满对话区 + 右栏，左侧会话列表保留。
 *
 * 本文件覆盖：
 * - 退出判定与全屏对账是纯函数（store/videoPresent）：画面源没了 / 换了会话自动退；用户用系统方式退出全屏时演示态跟着落；
 * - 壳桥（desktop/windowShell）：命令名与参数形状逐字对 tauri 的 window 插件；没有 internals / 被 ACL 拒时降级不抛；
 * - 层级取 theme/layers 的登记值：压住同段页内浮层，但低于弹窗段（演示时的确认框仍要能点）；
 * - 演示层本身：铺满（absolute inset:0）、画面 object-fit:contain 不拉伸不裁剪、出口在位、摄像头镜像跟 store；
 *   全屏态下没有顶栏 / 状态角标 / 来源切换，只有右上角出口，黑边是正黑；
 * - 三面壳：全屏时 AppShell 的侧栏与顶部让出区、ChatPage 的对话区与右栏一起收起来（display:none，退出即原样回来）；
 * - 小窗：演示中自己收起来（不出两份画面），底栏「放大演示」入口在没画面时置灰。
 * 本仓前端测试没有 DOM：静态渲染（renderToStaticMarkup）读 store 初始状态，播种用 helpers/ssrStore.seedStore。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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

import ChatPage from '../src/pages/ChatPage';
import { AppShell } from '../src/layout/AppShell';
import { VideoPresentOverlay } from '../src/components/chat/VideoPresentOverlay';
import { VideoWindow, videoWindowFallback } from '../src/components/chat/VideoWindow';
import { canPresentVideo, presentEntryHint, reconcileFullscreen, sessionKeyOf, shouldExitPresent } from '../src/store/videoPresent';
import { WINDOW_COMMAND, createWindowShell, type WindowShellHost } from '../src/desktop/windowShell';
import { Z_METRICS_DRAWER, Z_MODAL_BASE, Z_RESIZE_HANDLE, Z_VIDEO_PRESENT, Z_VIDEO_WINDOW } from '../src/theme/layers';
import { useUiLayout, type UiLayoutValues } from '../src/store/uiLayout';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { getMessages } from '../src/i18n/messages';
import { useLocaleStore } from '../src/i18n/locale';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const t = zh.chat.videoPresent;
const LOCALES = ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const;

function seedSession(partial: Partial<InteractionSessionState>): void {
  seedStore(useInteractionSessionStore, partial);
}
function seedLayout(partial: Partial<UiLayoutValues>): void {
  seedStore(useUiLayout, partial as never);
}

function renderOverlay(): string {
  return renderToStaticMarkup(<VideoPresentOverlay />);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedLayout({ videoPresenting: false, videoPresentFullscreen: false, cameraMirrored: true, asideCollapsed: false, sidebarCollapsed: false });
  seedSession({ status: 'idle', session: null, videoSource: null, videoStreamNonce: 0 });
});

describe('退出判定（纯函数）', () => {
  it('没有画面源 = 不能演示', () => {
    expect(canPresentVideo(null)).toBe(false);
    expect(canPresentVideo('camera')).toBe(true);
    expect(canPresentVideo('screen')).toBe(true);
    expect(canPresentVideo('screen_camera')).toBe(true);
  });

  it('不在演示态：永远不用退', () => {
    expect(shouldExitPresent({ presenting: false, videoSource: null, sessionKey: 'a', enteredFor: 'b' })).toBe(false);
  });

  it('画面源消失（关画面 / 屏幕共享被停）→ 退出', () => {
    expect(shouldExitPresent({ presenting: true, videoSource: null, sessionKey: 'a', enteredFor: 'a' })).toBe(true);
  });

  it('换到另一个会话 → 退出；还是同一个会话 → 留着', () => {
    expect(shouldExitPresent({ presenting: true, videoSource: 'screen', sessionKey: 'b', enteredFor: 'a' })).toBe(true);
    expect(shouldExitPresent({ presenting: true, videoSource: 'screen', sessionKey: 'a', enteredFor: 'a' })).toBe(false);
  });

  it('进入时还没有会话（本地预览）→ 之后会话建立不算换台', () => {
    expect(shouldExitPresent({ presenting: true, videoSource: 'camera', sessionKey: 'a', enteredFor: null })).toBe(false);
  });

  it('会话结束但画面还在 → 不自动退（让用户自己退）', () => {
    expect(shouldExitPresent({ presenting: true, videoSource: 'camera', sessionKey: null, enteredFor: 'a' })).toBe(false);
  });

  it('会话身份：sessionId 优先，没号时退 startedAt，都没有 = null', () => {
    expect(sessionKeyOf({ sessionId: 's1', startedAt: 10 })).toBe('s1');
    expect(sessionKeyOf({ startedAt: 10 })).toBe(10);
    expect(sessionKeyOf(null)).toBe(null);
    expect(sessionKeyOf(undefined)).toBe(null);
  });
});

describe('层级阶梯', () => {
  it('演示层压住同段所有页内浮层', () => {
    expect(Z_VIDEO_PRESENT).toBeGreaterThan(Z_VIDEO_WINDOW);
    expect(Z_VIDEO_PRESENT).toBeGreaterThan(Z_METRICS_DRAWER);
    expect(Z_VIDEO_PRESENT).toBeGreaterThan(Z_RESIZE_HANDLE);
  });

  it('演示层低于弹窗段：演示期间的确认框 / 设置弹窗仍在最上面', () => {
    expect(Z_VIDEO_PRESENT).toBeLessThan(Z_MODAL_BASE);
  });
});

describe('演示层', () => {
  it('没开演示 → 不渲染', () => {
    seedSession({ videoSource: 'screen' });
    expect(renderOverlay()).toBe('');
  });

  it('开了演示但没有画面 → 不渲染（不给人看一块黑）', () => {
    seedLayout({ videoPresenting: true });
    expect(renderOverlay()).toBe('');
  });

  it('铺满容器、层级取登记值、画面按原始比例 contain 不拉伸', () => {
    seedLayout({ videoPresenting: true });
    seedSession({ videoSource: 'screen', status: 'connected' });
    const html = renderOverlay();
    const root = /<div[^>]*class="cpm-video-present"[^>]*style="([^"]*)"/.exec(html)?.[1] ?? /<div[^>]*style="([^"]*)"[^>]*class="cpm-video-present"/.exec(html)?.[1] ?? '';
    expect(root).toContain('position:absolute');
    expect(root).toContain('inset:0');
    expect(root).toContain(`z-index:${Z_VIDEO_PRESENT}`);
    const video = /<video[^>]*style="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(video).toContain('object-fit:contain');
    expect(video).toContain('width:100%');
    expect(video).toContain('height:100%');
    // 画面格子自己按剩余空间伸缩：容器变宽变窄（窗口缩放 / 收右栏 / 拖侧栏）由 CSS 重排，不写死像素
    expect(html).toContain('flex:1 1 0');
    expect(html).not.toMatch(/<video[^>]*style="[^"]*(^|;)(width|height):\d+px/);
  });

  it('可读可退：区域有名字、退出按钮带文案与 Esc 说明、来源切换成组', () => {
    seedLayout({ videoPresenting: true });
    seedSession({ videoSource: 'screen', status: 'connected' });
    const html = renderOverlay();
    expect(html).toContain(`aria-label="${t.region}"`);
    expect(html).toContain(t.exit);
    expect(html).toContain(`aria-label="${t.toolbar}"`);
    expect(html).toContain(zh.chat.videoWindow.switchToCamera);
    expect(html).toContain(zh.chat.videoWindow.switchToScreen);
    expect(html).toContain(zh.chat.videoWindow.switchToScreenWithCamera);
  });

  it('退出按钮带可见的 Esc 键帽，且永远不被说明文字挤掉（俄文等长文案下仍完整）', () => {
    seedLayout({ videoPresenting: true });
    seedSession({ videoSource: 'screen', status: 'connected' });
    const html = renderOverlay();
    expect(html).toMatch(/<kbd[^>]*>Esc<\/kbd>/);
    // 左边说明成组可缩（省略号），右边控件 flex:none
    expect(html).toMatch(/<span style="flex:1 1 auto;min-width:0[^"]*overflow:hidden"/);
    expect(html).toMatch(/text-overflow:ellipsis/);
    const exitButton = /<button[^>]*style="([^"]*)"[^>]*>(?:(?!<\/button>).)*Esc/s.exec(html)?.[1] ?? '';
    expect(exitButton).toContain('flex:none');
  });

  it('摄像头镜像跟 store 走（与小窗同一位）', () => {
    seedLayout({ videoPresenting: true, cameraMirrored: true });
    seedSession({ videoSource: 'camera', status: 'connected' });
    expect(renderOverlay()).toMatch(/<video[^>]*style="[^"]*transform:scaleX\(-1\)/);
    seedLayout({ cameraMirrored: false });
    expect(renderOverlay()).not.toContain('scaleX(-1)');
  });

  it('屏幕来源不镜像，也不出翻转按钮', () => {
    seedLayout({ videoPresenting: true, cameraMirrored: true });
    seedSession({ videoSource: 'screen', status: 'connected' });
    const html = renderOverlay();
    expect(html).not.toContain('scaleX(-1)');
    expect(html).not.toContain(zh.chat.videoWindow.mirrorCamera);
  });

  it('纯音频会话里演示：角标说清画面没送进模型', () => {
    seedLayout({ videoPresenting: true });
    seedSession({ videoSource: 'camera', status: 'connected', session: { type: 'session.state', active: true, muted: false, mediaMode: 'audio' } as never });
    expect(renderOverlay()).toContain(zh.chat.videoWindow.audioOnly);
  });

  it('六语都有演示文案（非空），全屏那条也在，且都带 Esc 的说法', () => {
    for (const locale of LOCALES) {
      const words = getMessages(locale).chat.videoPresent;
      for (const [key, value] of Object.entries(words)) {
        expect(typeof value === 'string' && value !== '', `${locale}.${key}`).toBe(true);
      }
      expect(words.exitHint.toLowerCase()).toContain('esc');
      // 全屏提示要跟用户说清「怎么出来」：各语言的 Esc 写法（Esc / Échap）都认
      expect(/esc|échap/i.test(words.enterHintFullscreen), `${locale}.enterHintFullscreen`).toBe(true);
      expect(words.enterHintFullscreen).not.toBe(words.enterHint);
    }
  });
});

describe('视频小窗', () => {
  const ref = { current: null } as React.RefObject<HTMLDivElement>;

  it('底栏有「放大演示」入口；没有画面时置灰', () => {
    seedSession({ videoSource: 'screen', status: 'connected' });
    const html = renderToStaticMarkup(<VideoWindow containerRef={ref} />);
    expect(html).toContain(`aria-label="${t.enter}"`);
    const button = new RegExp(`<button[^>]*aria-label="${t.enter}"`).exec(html)?.[0] ?? '';
    expect(button).not.toContain('disabled');

    seedSession({ videoSource: null, session: { type: 'session.state', active: true, muted: false, mediaMode: 'video' } as never });
    const idle = renderToStaticMarkup(<VideoWindow containerRef={ref} />);
    const idleButton = new RegExp(`<button[^>]*disabled[^>]*aria-label="${t.enter}"|<button[^>]*aria-label="${t.enter}"[^>]*disabled`).exec(idle);
    expect(idleButton).not.toBeNull();
  });

  it('底栏多一个按钮后说明文字让位：可缩 + 省略号，不挤出条外压住缩放角', () => {
    seedSession({ videoSource: 'camera', status: 'connected' });
    const html = renderToStaticMarkup(<VideoWindow containerRef={ref} />);
    const hint = new RegExp(`<span[^>]*style="([^"]*)"[^>]*>${zh.chat.videoWindow.dragHintEnlarge}`).exec(html)?.[1] ?? '';
    expect(hint).toContain('flex:0 1 auto');
    expect(hint).toContain('min-width:0');
    expect(hint).toContain('text-overflow:ellipsis');
    expect(hint).toContain('padding-right:8px');
  });

  it('默认位：主区量得到就贴主区右上角；量不到（刚挂载 / 演示期间主区被收起来）退到视口右上角，不许算到屏幕外', () => {
    expect(videoWindowFallback({ right: 1200, top: 40, width: 900 }, 1440, 224)).toEqual({ x: 1200 - 224 - 18, y: 102 });
    // 主区 display:none → 量出来 0×0：照着算会得到 x=-242（退出演示后小窗就不见了）
    expect(videoWindowFallback({ right: 0, top: 0, width: 0 }, 1440, 224)).toEqual({ x: 1440 - 224 - 18, y: 62 });
    expect(videoWindowFallback(undefined, 1440, 224)).toEqual({ x: 1440 - 224 - 18, y: 62 });
    // 视口比小窗还窄也别给负数
    expect(videoWindowFallback(undefined, 100, 224).x).toBe(18);
  });

  it('演示中小窗收起来，不出两份画面', () => {
    seedLayout({ videoPresenting: true });
    seedSession({ videoSource: 'screen', status: 'connected' });
    expect(renderToStaticMarkup(<VideoWindow containerRef={ref} />)).toBe('');
  });
});

describe('对话页里的位置', () => {
  function renderChat(): string {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['sessions', 50], []);
    client.setQueryData(['tasks'], []);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/chat']}>
          <ChatPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('演示层挂在对话页根上（盖住对话区 + 右栏），不是塞在对话区里', () => {
    seedLayout({ videoPresenting: true, asideCollapsed: false });
    seedSession({ videoSource: 'screen', status: 'connected' });
    const html = renderChat();
    expect(html).toContain('cpm-video-present');
    // 右栏先出、演示层后出 = 两者同级，演示层盖得住右栏；在 .cpm-chat-main 里就只能盖住对话区
    expect(html.indexOf('cpm-chat-aside')).toBeGreaterThan(-1);
    expect(html.indexOf('cpm-video-present')).toBeGreaterThan(html.indexOf('cpm-chat-aside'));
    // 根容器是定位基准（演示层 absolute inset:0 贴着它）
    expect(/^<div style="[^"]*position:relative/.test(html)).toBe(true);
  });

  it('没开演示：对话页与原来一样，不多出一层', () => {
    seedSession({ videoSource: 'screen', status: 'connected' });
    expect(renderChat()).not.toContain('cpm-video-present');
  });

  it('全屏演示：对话区与右栏一起收起来（display:none 保住各自状态，不是卸载）', () => {
    seedLayout({ videoPresenting: true, videoPresentFullscreen: true, asideCollapsed: false });
    seedSession({ videoSource: 'screen', status: 'connected' });
    const html = renderChat();
    expect(/<div[^>]*class="cpm-chat-main"[^>]*style="[^"]*display:none/.test(html)).toBe(true);
    expect(/<aside[^>]*class="cpm-chat-aside"[^>]*style="[^"]*display:none/.test(html)).toBe(true);
    // 收起来 ≠ 卸载：右栏的内容还在 DOM 里（退出全屏即原样回来）
    expect(html).toContain('cpm-chat-aside');
    expect(html).toContain('cpm-video-present');
  });
});

describe('壳桥 desktop/windowShell', () => {
  function fakeHost(answers: Record<string, unknown> = {}): { host: WindowShellHost; calls: Array<[string, Record<string, unknown> | undefined]> } {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const host: WindowShellHost = {
      __TAURI_INTERNALS__: {
        invoke: (cmd, args) => {
          calls.push([cmd, args]);
          const answer = answers[cmd];
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        },
      },
    };
    return { host, calls };
  }

  it('命令名与参数形状逐字对 tauri 的 window 插件（不带 label = 作用在本窗口）', async () => {
    const { host, calls } = fakeHost({ [WINDOW_COMMAND.isFullscreen]: true });
    const shell = createWindowShell(host);
    expect(shell.native).toBe(true);
    await expect(shell.setFullscreen(true)).resolves.toBe(true);
    await expect(shell.isFullscreen()).resolves.toBe(true);
    expect(calls).toEqual([
      ['plugin:window|set_fullscreen', { value: true }],
      ['plugin:window|is_fullscreen', {}],
    ]);
    expect(calls.every(([, args]) => !('label' in (args ?? {})))).toBe(true);
  });

  it('浏览器里（没有 internals）：native=false，两个方法都不抛', async () => {
    const shell = createWindowShell({});
    expect(shell.native).toBe(false);
    await expect(shell.setFullscreen(true)).resolves.toBe(false);
    await expect(shell.isFullscreen()).resolves.toBe(null);
  });

  it('壳没放行权限（ACL 拒）：问不到回 null、设不动回 false —— 调用方据此降级', async () => {
    const denied = new Error('window.set_fullscreen not allowed. Permissions associated with this command: …');
    const { host } = fakeHost({ [WINDOW_COMMAND.isFullscreen]: denied, [WINDOW_COMMAND.setFullscreen]: denied });
    const shell = createWindowShell(host);
    await expect(shell.isFullscreen()).resolves.toBe(null);
    await expect(shell.setFullscreen(true)).resolves.toBe(false);
  });

  it('is_fullscreen 回非 true 的值一律按 false（壳版本不一致时不乱猜）', async () => {
    const { host } = fakeHost({ [WINDOW_COMMAND.isFullscreen]: 'yes' });
    await expect(createWindowShell(host).isFullscreen()).resolves.toBe(false);
  });
});

describe('全屏对账与入口提示（纯函数）', () => {
  it('壳报全屏 → 界面进全屏态', () => {
    expect(reconcileFullscreen({ presenting: true, confirmed: false, fullscreen: true })).toEqual({ presentFullscreen: true, exitPresent: false });
  });

  it('下完命令、全屏动画还没完（没确认过）→ 只是还没进全屏，不算用户退出', () => {
    expect(reconcileFullscreen({ presenting: true, confirmed: false, fullscreen: false })).toEqual({ presentFullscreen: false, exitPresent: false });
  });

  it('确认进过全屏后又不是全屏了（绿灯 / ⌃⌘F / 菜单）→ 演示态跟着退', () => {
    expect(reconcileFullscreen({ presenting: true, confirmed: true, fullscreen: false })).toEqual({ presentFullscreen: false, exitPresent: true });
  });

  it('不在演示态：全屏态一律落回 false，不碰演示', () => {
    expect(reconcileFullscreen({ presenting: false, confirmed: true, fullscreen: true })).toEqual({ presentFullscreen: false, exitPresent: false });
  });

  it('过期的回答一律不算（壳的 IPC 回包不保证顺序：先问的 false 比后问的 true 晚回来，照它办事会刚进全屏就被踢出来）', () => {
    expect(reconcileFullscreen({ presenting: true, confirmed: true, fullscreen: false, stale: true })).toBe(null);
    expect(reconcileFullscreen({ presenting: true, confirmed: true, fullscreen: true, stale: true })).toBe(null);
    // 同一条回答不过期时才生效
    expect(reconcileFullscreen({ presenting: true, confirmed: true, fullscreen: false, stale: false })).toEqual({ presentFullscreen: false, exitPresent: true });
  });

  it('入口提示按实际走哪条路给：壳里说全屏，浏览器里说铺满对话区 + 右栏', () => {
    expect(presentEntryHint(true, t)).toBe(t.enterHintFullscreen);
    expect(presentEntryHint(false, t)).toBe(t.enterHint);
    expect(t.enterHintFullscreen).not.toBe(t.enterHint);
  });
});

describe('全屏演示层', () => {
  beforeEach(() => {
    seedLayout({ videoPresenting: true, videoPresentFullscreen: true });
    seedSession({ videoSource: 'screen', status: 'connected' });
  });

  it('窗口里只剩画面 + 黑边：没有顶栏 / 状态角标 / 来源切换，黑边是正黑、四边不留内边距', () => {
    const html = renderOverlay();
    expect(html).not.toContain(t.toolbar);
    expect(html).not.toContain(zh.chat.videoWindow.sending);
    expect(html).not.toContain(zh.chat.videoWindow.switchToCamera);
    const root = /<div[^>]*class="cpm-video-present is-fullscreen"[^>]*style="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(root).toContain('background:#000');
    expect(html).toMatch(/<div style="flex:1 1 0;[^"]*padding:0"/);
  });

  it('右上角留一个出口：退出按钮 + Esc 键帽，常驻可见（半透明而不是藏起来）', () => {
    const html = renderOverlay();
    const corner = /<span class="cpm-video-present-exit" style="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(corner).toContain('position:absolute');
    expect(corner).toContain('top:12px');
    expect(corner).toContain('right:12px');
    expect(html).toContain(t.exit);
    expect(html).toMatch(/<kbd[^>]*>Esc<\/kbd>/);
    expect(html).toContain('aria-keyshortcuts="Escape"');
    // 常驻半透明而不是藏起来；整块一起淡
    expect(corner).toMatch(/opacity:0\.\d+/);
    // 暗底挂在外层 span 上：玻璃主题给 .ant-btn 的背景带 !important，按钮自己的内联背景按不住
    expect(corner).toContain('background:rgba(0,0,0,.58)');
  });

  it('出口只有一个：按钮不挂 tooltip（再浮一块说同一件事的标签就是第二个出口，还会压住画面）', () => {
    const html = renderOverlay();
    expect(html).not.toContain(t.exitHint);
    // 整层只有一个 <button>（来源切换那一组在全屏态本就不渲染）
    expect(html.match(/<button/g) ?? []).toHaveLength(1);
    // tooltip 的无障碍挂钩也不该在（AntD 挂 tooltip 会给按钮加 aria-describedby）
    expect(html).not.toContain('aria-describedby');
  });

  it('画面照旧 contain：保持原始宽高比，不拉伸也不裁剪', () => {
    const video = /<video[^>]*style="([^"]*)"/.exec(renderOverlay())?.[1] ?? '';
    expect(video).toContain('object-fit:contain');
    expect(video).not.toContain('object-fit:cover');
  });

  it('退出全屏（只剩页内演示态）：顶栏与来源切换回来，黑边回到演示底色，出口的 tooltip 也回来', () => {
    seedLayout({ videoPresentFullscreen: false });
    const html = renderOverlay();
    expect(html).toContain(t.toolbar);
    expect(html).toContain(zh.chat.videoWindow.switchToCamera);
    expect(html).not.toContain('is-fullscreen');
    expect(html).toContain('aria-describedby');
  });
});

describe('三面界面壳', () => {
  function renderShell(): string {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['sessions', 50], []);
    client.setQueryData(['tasks'], []);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/chat']}>
          <AppShell>
            <div />
          </AppShell>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('全屏演示：左侧会话列表收起来，顶部让出区也归零', () => {
    seedLayout({ videoPresenting: true, videoPresentFullscreen: true });
    const html = renderShell();
    const aside = /<aside[^>]*class="cpm-glass-sidebar[^"]*"[^>]*style="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(aside).toContain('display:none');
    expect(/<div class="cpm-shell" style="[^"]*padding-top:0(;|")/.test(html)).toBe(true);
  });

  it('不在全屏演示：侧栏与顶部让出区照旧', () => {
    const html = renderShell();
    const aside = /<aside[^>]*class="cpm-glass-sidebar[^"]*"[^>]*style="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(aside).toContain('display:flex');
    expect(html).toContain('padding-top:var(--cpm-titlebar-inset, 0px)');
  });
});
