/**
 * 语音转写 · 本机自启的前端纯逻辑：配置表单联动显示（uiHint.visibleWhen 按草稿值）、卡片状态判定、
 * 生效模型 / 就绪判定 / 下载百分比 / 需要轮询的忙态；默认开启口径下的主动作与清单按钮文案
 * （关掉 → 开启 / 外部方式 → 改用本机 / 模型缺失 → 下载 / 失败 → 重试 / 下载中与就绪无按钮）、外部服务失败判定。
 */
import { describe, expect, it } from 'vitest';
import { isFieldVisible } from '../src/components/ConfigForm';
import { asrCardState, asrPrimaryAction, asrVerifyProblemText } from '../src/components/settings/AsrLocalModelCard';
import { asrQuickLabel } from '../src/components/setup/AsrQuickEnable';
import { asrBusy, asrDownloadPercent, asrLocalReady, asrMb, asrRemoteFailing, effectiveAsrModel } from '../src/hooks/useAsrLocal';
import { getMessages } from '../src/i18n/messages';
import type { AsrLocalModelInfo, AsrStatus } from '../src/types/api';

const hint = (visibleWhen?: { key: string; equals: string[] }) => ({ uiHint: { label: 'x', tier: 'common' as const, ...(visibleWhen !== undefined ? { visibleWhen } : {}) } });

function model(id: AsrLocalModelInfo['id'], patch: Partial<AsrLocalModelInfo> = {}): AsrLocalModelInfo {
  return {
    id,
    label: id,
    origin: '',
    sizeBytes: id === 'sensevoice-small' ? 239_549_735 : id === 'paraformer-zh-small' ? 81_904_027 : 26_355_706,
    residentMb: id === 'sensevoice-small' ? 840 : 360,
    punctuation: id === 'sensevoice-small',
    languages: '',
    installed: false,
    dir: '/tmp',
    download: { phase: 'idle', receivedBytes: 0, totalBytes: 239_549_735 },
    ...patch,
  };
}

function status(patch: Partial<AsrStatus> = {}, sensevoice: Partial<AsrLocalModelInfo> = {}): AsrStatus {
  return {
    enabled: true,
    provider: 'local',
    localModel: 'auto',
    effectiveModelId: 'sensevoice-small',
    autoModelId: 'sensevoice-small',
    totalMemoryBytes: 32 * 1024 ** 3,
    threads: 2,
    modelsRoot: '/tmp/models/asr',
    models: [model('sensevoice-small', sensevoice), model('paraformer-zh-small')],
    engine: { state: 'idle', queueLength: 0, idleReleaseMinutes: 5 },
    autoDownload: true,
    remote: { consecutiveFailures: 0, failures: 0, successes: 0, fallbackEnabled: true, fallbackReady: false, fallbacks: 0 },
    streaming: { enabled: true, active: false, model: model('zipformer-ctc-small-zh'), engine: { state: 'idle', streams: 0 } },
    ...patch,
  };
}

const FAILURE = { at: 2_000, kind: 'auth' as const, error: 'asr HTTP 401: denied' };

describe('ConfigForm 联动显示', () => {
  it('没有条件恒显示；有条件按草稿值（只认字符串）', () => {
    expect(isFieldVisible(hint(), {})).toBe(true);
    const local = hint({ key: 'provider', equals: ['local'] });
    expect(isFieldVisible(local, { provider: 'local' })).toBe(true);
    expect(isFieldVisible(local, { provider: 'remote' })).toBe(false);
    expect(isFieldVisible(local, {})).toBe(false);
    expect(isFieldVisible(hint({ key: 'provider', equals: ['remote', 'other'] }), { provider: 'other' })).toBe(true);
  });
});

describe('本机转写状态判定', () => {
  it('卡片状态：已关闭 / 外部服务 / 外部失败 / 未下载 / 下载中 / 下载失败 / 不可用 / 就绪', () => {
    expect(asrCardState(status({ enabled: false }))).toBe('off');
    expect(asrCardState(status({ provider: 'remote' }))).toBe('remote');
    expect(asrCardState(status({ provider: 'remote', remote: { ...status().remote, lastFailure: FAILURE, consecutiveFailures: 1, failures: 1 } }))).toBe('remoteFailing');
    expect(asrCardState(status())).toBe('notDownloaded');
    expect(asrCardState(status({}, { download: { phase: 'downloading', receivedBytes: 1, totalBytes: 2 } }))).toBe('downloading');
    expect(asrCardState(status({}, { download: { phase: 'error', receivedBytes: 1, totalBytes: 2, error: 'HTTP 404' } }))).toBe('downloadFailed');
    expect(asrCardState(status({ engine: { state: 'failed', queueLength: 0, idleReleaseMinutes: 5 } }, { installed: true }))).toBe('failed');
    expect(asrCardState(status({}, { installed: true }))).toBe('ready');
  });

  it('外部失败判定：外部方式、最近一次失败晚于最近一次成功才算；本机方式 / 关掉 / 已恢复都不算', () => {
    const failing = { ...status().remote, lastFailure: FAILURE, consecutiveFailures: 1, failures: 1 };
    expect(asrRemoteFailing(status({ provider: 'remote', remote: failing }))).toBe(true);
    expect(asrRemoteFailing(status({ provider: 'remote', remote: { ...failing, lastSuccessAt: 3_000 } }))).toBe(false);
    expect(asrRemoteFailing(status({ provider: 'remote', remote: { ...failing, lastSuccessAt: 1_000 } }))).toBe(true);
    expect(asrRemoteFailing(status({ remote: failing }))).toBe(false);
    expect(asrRemoteFailing(status({ provider: 'remote', enabled: false, remote: failing }))).toBe(false);
    expect(asrRemoteFailing(undefined)).toBe(false);
  });

  it('主动作与清单按钮文案（zh-CN / en）：关掉 → 开启、外部 → 改用本机、缺模型 → 下载、失败 → 重试；下载中 / 就绪没有按钮', () => {
    const zh = getMessages('zh-CN').asr.quick;
    const en = getMessages('en').asr.quick;
    const label = (s: AsrStatus, t = zh) => asrQuickLabel(s, effectiveAsrModel(s)!, t);
    expect(asrPrimaryAction('off')).toBe('enable');
    expect(label(status({ enabled: false }))).toBe('开启本机语音转写（首次下载约 228MB）');
    expect(label(status({ enabled: false }, { installed: true }))).toBe('开启本机语音转写');
    expect(label(status({ provider: 'remote', remote: { ...status().remote, lastFailure: FAILURE } }))).toBe('改用本机转写（需下载约 228MB）');
    expect(label(status({ provider: 'remote' }, { installed: true }), en)).toBe('Switch to on-device');
    expect(label(status())).toBe('下载模型（约 228MB）');
    expect(label(status({}, { download: { phase: 'error', receivedBytes: 1, totalBytes: 2, error: 'x' } }), en)).toBe('Download failed, retry');
    expect(label(status({}, { download: { phase: 'downloading', receivedBytes: 1, totalBytes: 2 } }))).toBeUndefined();
    expect(label(status({}, { installed: true }))).toBeUndefined();
    expect(asrPrimaryAction('failed')).toBeUndefined();
  });

  it('六语都有新文案（外部失败大类 / 限速 / 改用本机），英文复数按数量变', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const card = getMessages(locale).asr.card;
      expect(card.remote.kinds.auth.length, locale).toBeGreaterThan(0);
      expect(card.limited('1').includes('1'), locale).toBe(true);
      expect(card.switchLocal(228).includes('228'), locale).toBe(true);
      expect(card.state.remoteFailing.length, locale).toBeGreaterThan(0);
    }
    const en = getMessages('en').asr.card.remote;
    expect(en.fallbackActive(1)).toContain('1 segment (');
    expect(en.fallbackActive(3)).toContain('3 segments');
  });

  it('生效模型、就绪、百分比、MB、忙态', () => {
    expect(effectiveAsrModel(status({ effectiveModelId: 'paraformer-zh-small' }))?.id).toBe('paraformer-zh-small');
    expect(asrLocalReady(status())).toBe(false);
    expect(asrLocalReady(status({}, { installed: true }))).toBe(true);
    expect(asrLocalReady(status({ provider: 'remote' }, { installed: true }))).toBe(false);
    expect(asrDownloadPercent(model('sensevoice-small', { download: { phase: 'downloading', receivedBytes: 120_000_000, totalBytes: 239_549_735 } }))).toBe(50);
    expect(asrMb(239_549_735)).toBe(228);
    expect(asrBusy(status())).toBe(false);
    expect(asrBusy(status({}, { download: { phase: 'verifying', receivedBytes: 2, totalBytes: 2 } }))).toBe(true);
    expect(asrBusy(status({ engine: { state: 'loading', queueLength: 0, idleReleaseMinutes: 5 } }))).toBe(true);
    expect(asrBusy(undefined)).toBe(false);
  });

  it('校验结果文案：通过无问题；缺文件 / 体积不符 / SHA256 不符各说清哪个文件', () => {
    const t = getMessages('zh-CN').asr.card;
    const base = { rel: 'model.int8.onnx', path: '/x/model.int8.onnx', expectedSize: 100 * 1024 * 1024, expectedSha256: 'aa' };
    expect(asrVerifyProblemText({ id: 'sensevoice-small', ok: true, dir: '/x', files: [{ ...base, state: 'ok' }] }, t)).toBeUndefined();
    expect(asrVerifyProblemText({ id: 'sensevoice-small', ok: false, dir: '/x', files: [{ ...base, state: 'missing' }] }, t)).toBe('缺少文件 model.int8.onnx');
    expect(asrVerifyProblemText({ id: 'sensevoice-small', ok: false, dir: '/x', files: [{ ...base, state: 'size', size: 50 * 1024 * 1024 }] }, t)).toBe('model.int8.onnx 体积不符（盘上 50MB，应为 100MB）');
    expect(asrVerifyProblemText({ id: 'sensevoice-small', ok: false, dir: '/x', files: [{ ...base, state: 'sha256', sha256: 'bb' }] }, t)).toBe('model.int8.onnx SHA256 不符（文件损坏或不是这个模型）');
  });
});
