/**
 * 设置 › 关于与更新 · 更新卡动作区（AboutPanel UpdateActions / InstallResultAlert）按平台：
 * - macOS：能自动安装给「安装并重启」+「改为手动安装」，不能就「打开安装包」+ 原因原文（老行为不变）；
 * - Linux / Windows（autoInstallBlockedCode=platform-unsupported）：不给 macOS 的「打开安装包」，改给
 *   「在资源管理器中显示安装包 / 打开安装包所在文件夹」+「打开下载页」+ 手动安装指引（不显示「自动安装仅支持 macOS」原文）；
 * - install 回 reveal-installer：打开了 → 成功提示；没打开 → 机器码渲染的原因 + 安装包路径。
 * 静态渲染（本仓库前端测试不带 DOM），平台全靠 AppInfo.platform 注入。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// 依赖链上的桌面桥 / store 载入时会碰 window：载入前摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', origin: 'http://test.local', search: '' },
  };
});

import type { AppInfo, AppInstallResult, AppUpdateCheck, AppUpdateStatus } from '../src/api/app';
import { InstallResultAlert, UpdateActions } from '../src/components/settings/AboutPanel';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');

function info(overrides: Partial<AppInfo>): AppInfo {
  return {
    product: 'cpm-harness',
    version: '0.2.54',
    commit: 'abc1234',
    builtAt: '2026-12-01T00:00:00.000Z',
    channel: 'darwin-arm64',
    desktop: true,
    platform: 'darwin',
    arch: 'arm64',
    node: 'v22.23.3',
    home: '/home/me/.cpm-harness',
    dataDir: '/home/me/.cpm-harness/data',
    configFile: '/home/me/.cpm-harness/config.json',
    configFileExists: false,
    logFile: null,
    appPath: null,
    updateBase: 'https://example.invalid/',
    homepageUrl: 'https://example.invalid/home',
    userGuideUrl: 'https://example.invalid/guide',
    canAutoInstall: false,
    ...overrides,
  };
}

const CHECK: AppUpdateCheck = {
  current: '0.2.54',
  latest: { version: '0.2.55', pubDate: null, notes: '', size: 1024, sha256: 'a'.repeat(64), url: 'https://example.invalid/x' },
  hasUpdate: true,
  checkedAt: '2026-12-01T00:00:00.000Z',
  source: 'https://example.invalid/latest.json',
};

function ready(file: string): AppUpdateStatus {
  return { state: 'ready', version: '0.2.55', received: 1024, total: 1024, file, error: null };
}

function render(node: React.ReactElement): string {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  return renderToStaticMarkup(node);
}

function actions(appInfo: AppInfo, file: string, installResult: AppInstallResult | null = null): string {
  return render(
    <UpdateActions
      info={appInfo}
      check={CHECK}
      status={ready(file)}
      onDownload={() => undefined}
      onInstall={() => undefined}
      installResult={installResult}
      installBusy={false}
    />,
  );
}

describe('更新卡动作区：按平台给安装方式', () => {
  it('macOS 能自动安装：安装并重启 + 改为手动安装（老行为不变）', () => {
    const html = actions(info({ canAutoInstall: true }), '/Users/me/Downloads/cpm-harness-0.2.55.dmg');
    expect(html).toContain(zh.about.update.installAndRestart);
    expect(html).toContain(zh.about.update.installManually);
    expect(html).not.toContain(zh.about.update.openDownloadPage);
  });

  it('macOS 不能自动安装：打开安装包 + 原因原文', () => {
    const html = actions(
      info({ autoInstallBlockedReason: '应用正从安装盘运行', autoInstallBlockedCode: 'on-install-volume' }),
      '/Users/me/Downloads/cpm-harness-0.2.55.dmg',
    );
    expect(html).toContain(zh.about.update.openInstaller);
    expect(html).toContain(zh.about.update.cannotAutoInstall('应用正从安装盘运行'));
  });

  it('Linux：打开安装包所在文件夹 + 打开下载页 + 手动安装指引；不出 macOS 的「打开安装包」与「仅支持 macOS」原文', () => {
    const html = actions(
      info({ platform: 'linux', channel: 'linux-amd64', autoInstallBlockedReason: '自动安装仅支持 macOS', autoInstallBlockedCode: 'platform-unsupported' }),
      '/home/me/Downloads/cpm-harness-0.2.55-linux-amd64.tar.gz',
    );
    expect(html).toContain(zh.about.update.revealInstaller.linux);
    expect(html).toContain(zh.about.update.openDownloadPage);
    expect(html).toContain(zh.about.update.manualInstall.linux);
    // 按钮文字整段比（「打开安装包所在文件夹」里含「打开安装包」四个字）
    expect(html).not.toContain(`<span>${zh.about.update.openInstaller}</span>`);
    expect(html).not.toContain('仅支持 macOS');
  });

  it('没配产品首页（homepageUrl 空串）：不渲染「打开下载页」这条死链，其余照旧', () => {
    const html = actions(
      info({ platform: 'linux', channel: 'linux-amd64', homepageUrl: '', autoInstallBlockedReason: '自动安装仅支持 macOS', autoInstallBlockedCode: 'platform-unsupported' }),
      '/home/me/Downloads/cpm-harness-0.2.55-linux-amd64.tar.gz',
    );
    expect(html).not.toContain(zh.about.update.openDownloadPage);
    expect(html).toContain(zh.about.update.revealInstaller.linux);
    expect(html).toContain(zh.about.update.manualInstall.linux);
  });

  it('Windows：在资源管理器中显示安装包 + 手动安装指引（老后端没有机器码时同样按平台给指引）', () => {
    const html = actions(info({ platform: 'win32', channel: 'windows-amd64', autoInstallBlockedReason: '自动安装仅支持 macOS' }), 'C:\\Users\\me\\Downloads\\setup.exe');
    expect(html).toContain(zh.about.update.revealInstaller.windows);
    expect(html).toContain(zh.about.update.manualInstall.windows);
  });
});

describe('install 结果提示', () => {
  it('reveal-installer 打开了：成功提示；回落原因是 platform-unsupported 时不重复', () => {
    const html = render(
      <InstallResultAlert
        result={{ mode: 'open', restarting: false, action: 'reveal-installer', revealed: true, file: '/x', fallbackReason: '自动安装仅支持 macOS', fallbackCode: 'platform-unsupported' }}
      />,
    );
    expect(html).toContain(zh.about.update.installerRevealed);
    expect(html).not.toContain('仅支持 macOS');
  });

  it('reveal-installer 没打开：机器码渲染的原因 + 安装包路径（让用户手动找）', () => {
    const file = '/home/me/Downloads/cpm-harness-0.2.55-linux-amd64.tar.gz';
    const html = render(
      <InstallResultAlert result={{ mode: 'open', restarting: false, action: 'reveal-installer', revealed: false, revealError: 'app.opener_unavailable', file }} />,
    );
    expect(html).toContain(zh.about.update.installerRevealFailed(zh.desktop.errors.opener_unavailable, file));
  });

  it('macOS open-installer：显示桌面壳原文', () => {
    const html = render(<InstallResultAlert result={{ mode: 'open', restarting: false, action: 'open-installer', message: '已打开安装包：请先退出', file: '/x' }} />);
    expect(html).toContain('已打开安装包：请先退出');
  });
});

describe('六种语言都有新键', () => {
  it('revealInstaller / manualInstall / installerRevealFailed / openDownloadPage / revealingInstaller 非空', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ja', 'ko', 'ru'] as const) {
      const t = getMessages(locale).about.update;
      for (const value of [t.revealInstaller.mac, t.revealInstaller.windows, t.revealInstaller.linux, t.manualInstall.windows, t.manualInstall.linux, t.openDownloadPage, t.revealingInstaller, t.installerRevealed]) {
        expect(value.trim().length, locale).toBeGreaterThan(0);
      }
      expect(t.installerRevealFailed('R', '/F')).toContain('/F');
    }
  });
});
