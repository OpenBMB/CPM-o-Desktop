/**
 * coding 前台开的每个语音会话都带 session.start.options.surface='coding'——后端据此把本会话的委派交给本机 coding agent、
 * 低中风险授权可口头批准（原管理界面不带，委派照旧走任务模型）。
 * - sessionStartOptions（纯函数）恒带 surface，整帧过得了协议校验；
 * - store 真链路（假 WebSocket）：connect 与「重试」式 reconnect 发出的 session.start 都带。
 * 前端测试没有 DOM：麦克风 / 播放器换桩，WebSocket 换假类（只记 send），window 只摆 store 用到的几样。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { interactionClientMessageSchema } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46180', search: '' },
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  return {
    ...actual,
    createMicCapture: vi.fn(async () => ({ readLevel: () => 0, close: () => undefined })),
    PcmPlayer: class {
      enqueue(): void {}
      clear(): void {}
      close(): void {}
    },
  };
});
vi.mock('../src/api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/http')>()),
  apiGet: vi.fn(async () => []),
}));

import { sessionStartOptions, useInteractionSessionStore } from '../src/store/interactionSession';

const ENV = { timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480 };

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

function sessionStartOf(socket: FakeWebSocket): { type: string; options: Record<string, unknown> } {
  const frame = socket.sent.find((item) => item.type === 'session.start');
  if (frame === undefined) throw new Error('没有发 session.start');
  return frame as { type: string; options: Record<string, unknown> };
}

describe('sessionStartOptions', () => {
  it('恒带 surface=coding；整帧过得了协议校验', () => {
    const options = sessionStartOptions({ muteOnConnect: false, video: false, fc: true }, ENV);
    expect(options.surface).toBe('coding');
    expect(interactionClientMessageSchema.safeParse({ type: 'session.start', options }).success).toBe(true);
  });
});

describe('store：connect / reconnect 发出的 session.start', () => {
  beforeAll(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('navigator', { language: 'zh-CN' });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });
  afterEach(() => {
    useInteractionSessionStore.getState().disconnect();
  });

  it('connect 与「重试」式 reconnect 都带 surface=coding', async () => {
    await useInteractionSessionStore.getState().connect({ muteOnConnect: false, video: false, fc: true });
    const first = FakeWebSocket.instances.at(-1)!;
    first.accept();
    expect(sessionStartOf(first).options.surface).toBe('coding');
    expect(interactionClientMessageSchema.safeParse(sessionStartOf(first)).success).toBe(true);

    await useInteractionSessionStore.getState().reconnect({ muteOnConnect: true, video: false });
    const second = FakeWebSocket.instances.at(-1)!;
    expect(second).not.toBe(first);
    second.accept();
    expect(sessionStartOf(second).options.surface).toBe('coding');
  });
});

describe('session canvas preferences', () => {
  it('keeps visual profiles opt-in and scoped to video calls', () => {
    const plain = { muteOnConnect: false, video: true };
    const options = sessionStartOptions({ ...plain, visualProfile: 'detail' }, ENV);
    const parsed = interactionClientMessageSchema.parse({ type: 'session.start', options });
    expect(parsed).toMatchObject({ options: { visualProfile: 'detail' } });
    expect(sessionStartOptions(plain, ENV)).not.toHaveProperty('visualProfile');
    expect(sessionStartOptions({ ...plain, video: false, visualProfile: 'detail' }, ENV)).not.toHaveProperty('visualProfile');
    expect(interactionClientMessageSchema.safeParse({
      type: 'session.start', options: { ...options, visualProfile: 'unsupported' },
    }).success).toBe(false);
  });
});
