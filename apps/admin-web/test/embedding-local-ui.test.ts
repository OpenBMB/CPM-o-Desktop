/**
 * 本机 Embedding 的前端纯逻辑：卡片状态判定（按配置选中的那一档）、主按钮、选中模型 / 就绪 / 百分比 / MB / 忙态，
 * 以及六语文案都有新键、带数字的文案确实带数字。
 */
import { describe, expect, it } from 'vitest';
import {
  embeddingBusy,
  embeddingCardState,
  embeddingDownloadPercent,
  embeddingLocalReady,
  embeddingMb,
  embeddingPrimaryAction,
  selectedEmbeddingModel,
} from '../src/hooks/useEmbeddingLocal';
import { getMessages } from '../src/i18n/messages';
import type { EmbeddingLocalModelInfo, SearchEmbeddingStatus } from '../src/types/api';

const SMALL_BYTES = 135_138_591;
const LARGE_BYTES = 578_813_952;

function model(id: EmbeddingLocalModelInfo['id'], patch: Partial<EmbeddingLocalModelInfo> = {}): EmbeddingLocalModelInfo {
  const small = id === 'multilingual-e5-small';
  return {
    id,
    label: id,
    dim: small ? 384 : 1024,
    sizeBytes: small ? SMALL_BYTES : LARGE_BYTES,
    residentMb: small ? 250 : 900,
    installed: false,
    dir: '/tmp',
    download: { phase: 'idle', receivedBytes: 0, totalBytes: small ? SMALL_BYTES : LARGE_BYTES },
    ...patch,
  };
}

function status(patch: Partial<SearchEmbeddingStatus> = {}, small: Partial<EmbeddingLocalModelInfo> = {}, large: Partial<EmbeddingLocalModelInfo> = {}): SearchEmbeddingStatus {
  return {
    provider: 'local',
    localModel: 'multilingual-e5-small',
    models: [model('multilingual-e5-small', small), model('multilingual-e5-large', large)],
    engine: { state: 'idle' },
    vectorEnabled: false,
    modelsRoot: '/tmp/models/embedding',
    ...patch,
  };
}

describe('本机 Embedding 状态判定', () => {
  it('卡片状态：外部端点 / 未下载 / 下载中 / 校验中 / 下载失败 / 不可用 / 就绪', () => {
    expect(embeddingCardState(status({ provider: 'remote' }))).toBe('remote');
    expect(embeddingCardState(status())).toBe('notDownloaded');
    expect(embeddingCardState(status({}, { download: { phase: 'downloading', receivedBytes: 1, totalBytes: 2 } }))).toBe('downloading');
    expect(embeddingCardState(status({}, { download: { phase: 'verifying', receivedBytes: 2, totalBytes: 2 } }))).toBe('downloading');
    expect(embeddingCardState(status({}, { download: { phase: 'error', receivedBytes: 1, totalBytes: 2, error: 'HTTP 404' } }))).toBe('downloadFailed');
    expect(embeddingCardState(status({ engine: { state: 'failed', detail: 'boom' } }, { installed: true }))).toBe('failed');
    expect(embeddingCardState(status({}, { installed: true }))).toBe('ready');
    expect(embeddingCardState(status({ engine: { state: 'loading', modelId: 'multilingual-e5-small' } }, { installed: true }))).toBe('ready');
  });

  it('按配置选中的那一档判断：小档已装、选中大档未装 → 未下载；大档下载中 → 下载中；外部方式优先于一切', () => {
    expect(embeddingCardState(status({ localModel: 'multilingual-e5-large' }, { installed: true }))).toBe('notDownloaded');
    expect(embeddingCardState(status({ localModel: 'multilingual-e5-large' }, { installed: true }, { download: { phase: 'downloading', receivedBytes: 1, totalBytes: 2 } }))).toBe('downloading');
    expect(embeddingCardState(status({ localModel: 'multilingual-e5-large' }, {}, { installed: true }))).toBe('ready');
    expect(embeddingCardState(status({ provider: 'remote' }, { download: { phase: 'downloading', receivedBytes: 1, totalBytes: 2 } }))).toBe('remote');
    expect(embeddingCardState(status({ provider: 'remote', engine: { state: 'failed', detail: 'x' } }, { installed: true }))).toBe('remote');
  });

  it('主按钮：未下载 → 下载、下载失败 → 重试；其余没有', () => {
    expect(embeddingPrimaryAction('notDownloaded')).toBe('download');
    expect(embeddingPrimaryAction('downloadFailed')).toBe('retry');
    expect(embeddingPrimaryAction('remote')).toBeUndefined();
    expect(embeddingPrimaryAction('downloading')).toBeUndefined();
    expect(embeddingPrimaryAction('failed')).toBeUndefined();
    expect(embeddingPrimaryAction('ready')).toBeUndefined();
  });

  it('选中模型、就绪、百分比、MB、忙态', () => {
    expect(selectedEmbeddingModel(status())?.id).toBe('multilingual-e5-small');
    expect(selectedEmbeddingModel(status({ localModel: 'multilingual-e5-large' }))?.id).toBe('multilingual-e5-large');
    expect(selectedEmbeddingModel(undefined)).toBeUndefined();
    expect(embeddingLocalReady(status())).toBe(false);
    expect(embeddingLocalReady(status({}, { installed: true }))).toBe(true);
    expect(embeddingLocalReady(status({ provider: 'remote' }, { installed: true }))).toBe(false);
    expect(embeddingLocalReady(undefined)).toBe(false);
    expect(embeddingDownloadPercent(model('multilingual-e5-small', { download: { phase: 'downloading', receivedBytes: 67_569_295, totalBytes: SMALL_BYTES } }))).toBe(49);
    expect(embeddingDownloadPercent(model('multilingual-e5-small', { download: { phase: 'downloading', receivedBytes: 5, totalBytes: 0 } }))).toBe(0);
    expect(embeddingMb(SMALL_BYTES)).toBe(129);
    expect(embeddingMb(LARGE_BYTES)).toBe(552);
    expect(embeddingBusy(status())).toBe(false);
    expect(embeddingBusy(status({}, { download: { phase: 'verifying', receivedBytes: 2, totalBytes: 2 } }))).toBe(true);
    expect(embeddingBusy(status({}, {}, { download: { phase: 'downloading', receivedBytes: 1, totalBytes: 2 } }))).toBe(true);
    expect(embeddingBusy(status({ engine: { state: 'loading', modelId: 'multilingual-e5-small' } }))).toBe(true);
    expect(embeddingBusy(undefined)).toBe(false);
  });

  it('六语都有 embedding 文案；带数字的文案带数字；引导 Embedding 步 intro 提到 129 与「下载」', () => {
    for (const locale of ['zh-CN', 'en', 'fr', 'pt-BR', 'ru', 'ja', 'ko'] as const) {
      const m = getMessages(locale);
      const card = m.embedding.card;
      expect(card.title.length, locale).toBeGreaterThan(0);
      expect(card.downloadDefault(129).includes('129'), locale).toBe(true);
      expect(card.downloadSelected(552).includes('552'), locale).toBe(true);
      expect(card.dim(384).includes('384'), locale).toBe(true);
      expect(card.resident(250).includes('250'), locale).toBe(true);
      expect(card.engine.loadMs(1234).includes('1234'), locale).toBe(true);
      expect(card.removeConfirm('X').includes('X'), locale).toBe(true);
      expect(card.progress(64, 129, '3.0', 'hf-mirror.com'), locale).toContain('hf-mirror.com');
      expect(m.onboarding.steps.embedding.intro.includes('129'), locale).toBe(true);
      expect(m.settings.precheck.labels.embedding, locale).not.toMatch(/端点|endpoint|エンドポイント|엔드포인트|terminaison|точка/i);
    }
    expect(getMessages('en').embedding.card.state.notDownloaded).toBe('Model not downloaded');
  });
});
