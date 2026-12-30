/**
 * 语音模型链路状态判定单测（只有真实链路：未配置 / 已配置 / 连接中 / 已连接 / 连接失败）。
 * 界面上不存在「模拟 / mock」档——状态只由端点配置与服务端 session.state 决定。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import {
  deriveVoiceLink,
  voiceControlsReady,
  voiceLinkLabel,
  voiceLinkNeedsAttention,
  voiceLinkQueueCancelable,
  voiceLinkTag,
  type VoiceLinkInfo,
  type VoiceLinkInput,
  type VoiceLinkState,
} from '../src/store/voiceLink';

const ENDPOINT = 'wss://example.invalid/v1/realtime';

// 措辞从文案包按当前界面语言取；node 环境下系统语言解析成 en，断言按基准语言（zh-CN）写，先钉住
beforeAll(() => {
  useLocaleStore.getState().setPreference('zh-CN');
});

function input(partial: Partial<VoiceLinkInput>): VoiceLinkInput {
  return { configLoaded: true, backendWsUrl: ENDPOINT, dialect: 'semantic-v5', status: 'idle', session: null, ...partial };
}

describe('deriveVoiceLink', () => {
  it('暂停输入期间显示上下文已满和处理中，错误优先于切换状态', () => {
    const link = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'ready', switching: true } }));
    expect(link).toMatchObject({ state: 'connecting', switching: true });
    expect(voiceLinkLabel(link)).toBe('上下文长度已满，正在处理，输入已暂停…');
    expect(voiceLinkTag(link.state, link).text).toBe('处理中');
    expect(deriveVoiceLink(input({ status: 'connected', session: { active: false, switching: true, error: '超时', errorKind: 'closed' } })).state).toBe('failed');
  });

  it('无会话：配置没读到 → loading；端点留空 → unconfigured；已填 → ready（带端点与协议）', () => {
    expect(deriveVoiceLink(input({ configLoaded: false })).state).toBe('loading');
    expect(deriveVoiceLink(input({ backendWsUrl: '   ' }))).toMatchObject({ state: 'unconfigured', endpointConfigured: false, target: '' });
    expect(deriveVoiceLink(input({}))).toMatchObject({
      state: 'ready',
      endpointConfigured: true,
      // 后缀措辞是「协议」（shell.voiceLink.dialect）：运行键名仍叫 dialect，给用户看的词是协议
      target: `${ENDPOINT}（协议 semantic-v5）`,
    });
  });

  it('会话进行中：交互连接未就绪 / 语音模型未 active → connecting；active → connected', () => {
    expect(deriveVoiceLink(input({ status: 'connecting' })).state).toBe('connecting');
    expect(deriveVoiceLink(input({ status: 'connected', session: { active: false } })).state).toBe('connecting');
    expect(deriveVoiceLink(input({ status: 'connected', session: { active: true } })).state).toBe('connected');
  });

  it('WS 已连上但语音模型侧没就绪：backendPhase=queued / preparing → 仍是 connecting，措辞细分；ready 或缺省 → connected', () => {
    const queued = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'queued', queuePosition: 2 } }));
    expect(queued).toMatchObject({ state: 'connecting', phase: 'queued', queuePosition: 2 });
    expect(voiceLinkLabel(queued)).toBe('排队中（第 2 位）');
    expect(voiceLinkTag(queued.state, queued)).toEqual({ text: '排队中 · 第 2 位', color: 'blue' });
    // 网关没给位置
    const queuedNoPosition = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'queued' } }));
    expect(queuedNoPosition.queuePosition).toBeUndefined();
    expect(voiceLinkLabel(queuedNoPosition)).toBe('排队中…');
    expect(voiceLinkTag(queuedNoPosition.state, queuedNoPosition).text).toBe('排队中');

    const preparing = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'preparing', queuePosition: 1 } }));
    expect(preparing).toMatchObject({ state: 'connecting', phase: 'preparing' });
    expect(preparing.queuePosition).toBeUndefined(); // 位置只属于排队阶段
    expect(voiceLinkLabel(preparing)).toBe('模型准备中…');
    expect(voiceLinkTag(preparing.state, preparing).text).toBe('准备中');

    expect(deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'ready' } })).state).toBe('connected');
    // 老服务端不带 backendPhase：照旧按 active 判已连接
    expect(deriveVoiceLink(input({ status: 'connected', session: { active: true } })).state).toBe('connected');
    // 不带细分时措辞不变
    expect(voiceLinkLabel({ state: 'connecting' })).toBe('正在连接语音模型…');
    expect(voiceLinkTag('connecting').text).toBe('连接中');
  });

  it('冷启动追帧（session.state.catchUp）：服务端照报 preparing → 仍是准备中、语音栏照旧禁着，措辞带剩余秒数 / 待处理秒数', () => {
    const withEta = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'preparing', catchUp: { units: 23, etaSeconds: 12 } } }));
    expect(withEta).toMatchObject({ state: 'connecting', phase: 'preparing', catchUp: { units: 23, etaSeconds: 12 } });
    expect(voiceLinkLabel(withEta)).toBe('模型准备中…（还要约 12 秒）');
    expect(voiceLinkTag(withEta.state, withEta).text).toBe('准备中');
    expect(voiceControlsReady({ status: 'connected', inputPaused: false, backendPhase: 'preparing' })).toBe(false);
    // 刚开始追、估不出剩余时间：说还有多少秒音频没处理完
    const noEta = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'preparing', catchUp: { units: 23 } } }));
    expect(voiceLinkLabel(noEta)).toBe('模型准备中…（还有 23 秒音频待处理）');
    // 老服务端（不带 catchUp）的准备中措辞不变
    expect(voiceLinkLabel(deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'preparing' } })))).toBe('模型准备中…');
  });

  it('追帧保底到点仍没追上（catchUp.lagging）：已连接、语音栏可用，措辞如实说后端比实时慢；追平后（不带 catchUp）回到原措辞', () => {
    const lagging = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'ready', catchUp: { units: 22, lagging: true } } }));
    expect(lagging).toMatchObject({ state: 'connected', catchUp: { units: 22, lagging: true } });
    expect(voiceLinkLabel(lagging)).toBe('语音模型已连接（比实时慢约 22 秒，回应会延迟）');
    expect(voiceLinkTag(lagging.state, lagging).text).toBe('已连接');
    expect(voiceControlsReady({ status: 'connected', inputPaused: false, backendPhase: 'ready' })).toBe(true);
    const caughtUp = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'ready' } }));
    expect(caughtUp).not.toHaveProperty('catchUp');
    expect(voiceLinkLabel(caughtUp)).toBe('语音模型已连接');
    // 就绪后只认 lagging：不是 lagging 的 catchUp（不该出现）不改措辞
    const stray = deriveVoiceLink(input({ status: 'connected', session: { active: true, backendPhase: 'ready', catchUp: { units: 3 } } }));
    expect(stray).not.toHaveProperty('catchUp');
    expect(voiceLinkLabel(stray)).toBe('语音模型已连接');
  });

  it('追帧措辞六语都有（不回落成中文）', () => {
    const expected: Record<Exclude<Locale, 'zh-CN'>, [string, string, string]> = {
      en: ['Preparing model… (about 12 s left)', 'Preparing model… (23 s of audio still queued)', 'Voice model connected (about 22 s behind real time; replies will be delayed)'],
      fr: [
        'Préparation du modèle… (encore environ 12 s)',
        'Préparation du modèle… (23 s d’audio encore en attente)',
        'Modèle vocal connecté (environ 22 s de retard sur le temps réel ; les réponses seront retardées)',
      ],
      'pt-BR': [
        'Preparando o modelo… (faltam cerca de 12 s)',
        'Preparando o modelo… (23 s de áudio ainda na fila)',
        'Modelo de voz conectado (cerca de 22 s de atraso; as respostas vão demorar mais)',
      ],
      ru: [
        'Подготовка модели… (осталось около 12 с)',
        'Подготовка модели… (в очереди ещё 23 с аудио)',
        'Голосовая модель подключена (отстаёт от реального времени примерно на 22 с, ответы будут с задержкой)',
      ],
      ja: ['モデルを準備しています…（あと約 12 秒）', 'モデルを準備しています…（未処理の音声があと 23 秒分）', '音声モデルに接続しました（リアルタイムより約 22 秒遅れています。応答が遅れます）'],
      ko: ['모델 준비 중… (약 12초 남음)', '모델 준비 중… (처리 대기 중인 음성 23초)', '음성 모델에 연결됨 (실시간보다 약 22초 늦음, 응답이 지연됩니다)'],
    };
    try {
      for (const [locale, [etaText, unitsText, laggingText]] of Object.entries(expected) as Array<[Locale, [string, string, string]]>) {
        useLocaleStore.getState().setPreference(locale);
        expect(voiceLinkLabel({ state: 'connecting', phase: 'preparing', catchUp: { units: 23, etaSeconds: 12 } })).toBe(etaText);
        expect(voiceLinkLabel({ state: 'connecting', phase: 'preparing', catchUp: { units: 23 } })).toBe(unitsText);
        expect(voiceLinkLabel({ state: 'connected', catchUp: { units: 22, lagging: true } })).toBe(laggingText);
      }
    } finally {
      useLocaleStore.getState().setPreference('zh-CN');
    }
  });

  it('排队进度：网关给的位置 / 队列长度 / 预计等待 / 编号原样带进链路信息，一句话里写位置、人数与预计', () => {
    const session = {
      active: true,
      backendPhase: 'queued' as const,
      queuePosition: 3,
      queueLength: 4,
      queueEstimatedWaitSeconds: 45.5,
      queueTicketId: 'q_befaa6ff4f44',
    };
    const queued = deriveVoiceLink(input({ status: 'connected', session }));
    expect(queued).toMatchObject({
      state: 'connecting',
      phase: 'queued',
      queuePosition: 3,
      queueLength: 4,
      queueEstimatedWaitSeconds: 45.5,
      queueTicketId: 'q_befaa6ff4f44',
    });
    // 预计不到 1 分钟按秒向上取整
    expect(voiceLinkLabel(queued)).toBe('排队中（第 3 位，共 4 人，预计约 46 秒）');
    // 标签只放得下位置（详情在悬停 / 状态条）
    expect(voiceLinkTag(queued.state, queued)).toEqual({ text: '排队中 · 第 3 位', color: 'blue' });
    // 排队信息只属于排队阶段：准备中不带
    const preparing = deriveVoiceLink(input({ status: 'connected', session: { ...session, backendPhase: 'preparing' } }));
    for (const key of ['queuePosition', 'queueLength', 'queueEstimatedWaitSeconds', 'queueTicketId']) expect(preparing).not.toHaveProperty(key);
  });

  it('排队措辞：1 分钟起按分钟（四舍五入）；网关没给 / 估不出（0）/ 位置 0 的项不写，不补数字', () => {
    const queued = (extra: Partial<VoiceLinkInfo>): VoiceLinkInfo => ({ state: 'connecting', endpointConfigured: true, target: '', phase: 'queued', ...extra });
    expect(voiceLinkLabel(queued({ queuePosition: 2, queueLength: 9, queueEstimatedWaitSeconds: 60 }))).toBe('排队中（第 2 位，共 9 人，预计约 1 分钟）');
    expect(voiceLinkLabel(queued({ queuePosition: 5, queueEstimatedWaitSeconds: 149.9 }))).toBe('排队中（第 5 位，预计约 3 分钟）');
    expect(voiceLinkLabel(queued({ queuePosition: 1, queueEstimatedWaitSeconds: 0.2 }))).toBe('排队中（第 1 位，预计约 1 秒）');
    // 0 = 网关估不出（没有可参照的在跑会话）：不写「约 0 秒」
    expect(voiceLinkLabel(queued({ queuePosition: 2, queueLength: 2, queueEstimatedWaitSeconds: 0 }))).toBe('排队中（第 2 位，共 2 人）');
    expect(voiceLinkLabel(queued({ queueLength: 6 }))).toBe('排队中（共 6 人）');
    expect(voiceLinkLabel(queued({ queuePosition: 0 }))).toBe('排队中…');
    expect(voiceLinkLabel(queued({ queueEstimatedWaitSeconds: 30 }))).toBe('排队中（预计约 30 秒）');
    expect(voiceLinkLabel(queued({}))).toBe('排队中…');
  });

  it('排队提示旁的「取消排队」：只给本会话第一条连接的排队（会话切换中 / 有后台任务在跑 / 不在排队都不给）', () => {
    const queued = { state: 'connecting' as const, phase: 'queued' as const };
    const idle = { rotating: false, runningTasks: 0 };
    expect(voiceLinkQueueCancelable(queued, idle)).toBe(true);
    expect(voiceLinkQueueCancelable(queued, { ...idle, rotating: true })).toBe(false);
    expect(voiceLinkQueueCancelable(queued, { ...idle, runningTasks: 1 })).toBe(false);
    expect(voiceLinkQueueCancelable({ state: 'connecting', phase: 'preparing' }, idle)).toBe(false);
    expect(voiceLinkQueueCancelable({ state: 'connected' }, idle)).toBe(false);
    expect(voiceLinkQueueCancelable({ state: 'failed' }, idle)).toBe(false);
  });

  it('排队 / 准备中途出错：错误优先（failed），不再显示阶段', () => {
    const link = deriveVoiceLink(
      input({
        status: 'connected',
        session: { active: false, backendPhase: 'queued', queuePosition: 1, errorKind: 'closed', error: '语音模型关闭了会话：queue_full（queue is full）' },
      }),
    );
    expect(link).toMatchObject({ state: 'failed', errorKind: 'closed' });
    expect(link.phase).toBeUndefined();
  });

  it('阶段措辞跟随界面语言（六语都有，缺位置时也有兜底）', () => {
    const queued = { state: 'connecting' as const, phase: 'queued' as const, queuePosition: 3 };
    // 完整排队进度：第 2 位 / 共 5 人 / 预计 70 秒（≈ 1 分钟）、预计 40 秒
    const full = { state: 'connecting' as const, phase: 'queued' as const, queuePosition: 2, queueLength: 5, queueEstimatedWaitSeconds: 70 };
    const seconds = { ...full, queueEstimatedWaitSeconds: 40 };
    const expected: Record<Exclude<Locale, 'zh-CN'>, [string, string, string, string]> = {
      en: ['Queued (position 3)', 'Preparing model…', 'Queued (position 2 of 5, about 1 min)', 'Queued (position 2 of 5, about 40 s)'],
      fr: [
        'En file d’attente (position 3)',
        'Préparation du modèle…',
        'En file d’attente (position 2 sur 5, environ 1 min)',
        'En file d’attente (position 2 sur 5, environ 40 s)',
      ],
      'pt-BR': ['Na fila (posição 3)', 'Preparando o modelo…', 'Na fila (posição 2 de 5, cerca de 1 min)', 'Na fila (posição 2 de 5, cerca de 40 s)'],
      ru: ['В очереди (позиция 3)', 'Подготовка модели…', 'В очереди (позиция 2 из 5, ожидание около 1 мин)', 'В очереди (позиция 2 из 5, ожидание около 40 с)'],
      ja: ['順番待ち（3 番目）', 'モデルを準備しています…', '順番待ち（5 人中 2 番目、あと約 1 分）', '順番待ち（5 人中 2 番目、あと約 40 秒）'],
      ko: ['대기 중 (3번째)', '모델 준비 중…', '대기 중 (5명 중 2번째, 약 1분 남음)', '대기 중 (5명 중 2번째, 약 40초 남음)'],
    };
    try {
      for (const [locale, [queuedText, preparingText, fullText, secondsText]] of Object.entries(expected) as Array<[Locale, [string, string, string, string]]>) {
        useLocaleStore.getState().setPreference(locale);
        expect(voiceLinkLabel(queued)).toBe(queuedText);
        expect(voiceLinkLabel({ state: 'connecting', phase: 'preparing' })).toBe(preparingText);
        expect(voiceLinkLabel(full)).toBe(fullText);
        expect(voiceLinkLabel(seconds)).toBe(secondsText);
        // 一项都没有也有兜底，且是本语言的（不回落成中文）
        const bare = voiceLinkLabel({ state: 'connecting', phase: 'queued' });
        expect(bare).not.toBe('');
        expect(bare).not.toBe('排队中…');
        expect(voiceLinkTag('connecting', { phase: 'queued' }).text).not.toBe('');
      }
    } finally {
      useLocaleStore.getState().setPreference('zh-CN');
    }
  });

  it('服务端 errorKind=unconfigured → unconfigured（即使本地配置缓存还显示已填）', () => {
    const link = deriveVoiceLink(
      input({
        status: 'connected',
        session: { active: false, errorKind: 'unconfigured', error: '语音模型未配置：请在「设置 › 模型与端点 › 前台语音模型」填写模型端点…' },
      }),
    );
    expect(link.state).toBe('unconfigured');
    expect(link.reason).toContain('语音模型未配置');
  });

  it('连不上 / 被关闭 / 通道占用 → failed，原因原样透出，措辞按类别区分', () => {
    const unreachable = deriveVoiceLink(
      input({ status: 'connected', session: { active: false, errorKind: 'unreachable', error: '连不上语音模型：connect ECONNREFUSED 127.0.0.1:1' } }),
    );
    expect(unreachable).toMatchObject({ state: 'failed', errorKind: 'unreachable' });
    expect(unreachable.reason).toContain('ECONNREFUSED');
    expect(voiceLinkLabel(unreachable)).toBe('连不上语音模型');
    expect(voiceLinkLabel({ state: 'failed', errorKind: 'closed' })).toBe('与语音模型的连接已断开');
    expect(voiceLinkLabel({ state: 'failed', errorKind: 'busy' })).toBe('语音模型通道被占用');
    // 旧服务端没带 errorKind：仍按 failed 呈现，不猜测
    expect(deriveVoiceLink(input({ status: 'connected', session: { active: false, error: '某种错误' } })).state).toBe('failed');
  });
});

describe('标签与措辞：没有任何「模拟 / mock / 真机」字样', () => {
  const states: VoiceLinkState[] = ['loading', 'unconfigured', 'ready', 'connecting', 'connected', 'failed'];

  it('每个状态的标签 / 一句话都只描述真实状态', () => {
    for (const state of states) {
      const words = `${voiceLinkLabel({ state })} ${voiceLinkTag(state).text}`;
      expect(words).not.toMatch(/模拟|mock|真机/i);
    }
    expect(voiceLinkTag('connected').text).toBe('已连接');
    expect(voiceLinkTag('unconfigured')).toEqual({ text: '未配置', color: 'gold' });
    expect(voiceLinkTag('failed')).toEqual({ text: '连接失败', color: 'red' });
  });

  it('只有未配置 / 失败需要用户处理', () => {
    expect(states.filter(voiceLinkNeedsAttention)).toEqual(['unconfigured', 'failed']);
  });
});
