/**
 * 新会话的分组怎么落到 session.start（store/interactionSession）：
 * - sessionStartOptions（纯函数）：groupId 有值且不是默认分组才带；其余可选项照旧有值才带；整帧过得了协议校验；
 * - reconnectOptions（纯函数）：调用方没带分组时沿用上一次 connect 的分组，显式带了听调用方的；
 * - store 真链路（假 WebSocket）：connect 带分组 → session.start.options.groupId；链路条「重试」式的 reconnect
 *   （只带静音与视频意图）开的新会话留在原分组；默认分组的会话重连照样不带；
 * - 桌宠起的会话（pet/session.connectOptionsFromPrefs）不带分组 = 进默认分组。
 * 本仓前端测试没有 DOM：麦克风 / 播放器换桩，WebSocket 换假类（只记 send），window 只摆 store 用到的几样。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { interactionClientMessageSchema } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', search: '' },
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

import { reconnectOptions, sessionStartOptions, useInteractionSessionStore, type ConnectOptions } from '../src/store/interactionSession';
import { connectOptionsFromPrefs } from '../src/pet/session';
import { DEFAULT_SESSION_GROUP_ID } from '../src/api/sessions';
import { SHARED_MEMORY_NAMESPACE } from '../src/store/sessionPrefs';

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

/** 某条连接发出的 session.start 帧。 */
function sessionStartOf(socket: FakeWebSocket): { type: string; options: Record<string, unknown> } {
  const frame = socket.sent.find((item) => item.type === 'session.start');
  if (frame === undefined) throw new Error('没有发 session.start');
  return frame as { type: string; options: Record<string, unknown> };
}

async function connectAndAccept(options: ConnectOptions): Promise<FakeWebSocket> {
  await useInteractionSessionStore.getState().connect(options);
  const socket = FakeWebSocket.instances.at(-1)!;
  socket.accept();
  return socket;
}

describe('sessionStartOptions：connect 选项 → session.start.options', () => {
  it('自建分组：带 groupId；整帧过得了协议校验', () => {
    const options = sessionStartOptions({ muteOnConnect: false, video: false, fc: true, groupId: 'g1' }, ENV);
    expect(options).toEqual({ muteOnConnect: false, video: false, fc: true, groupId: 'g1', ...ENV, shareFullTextWithBackground: true });
    expect(interactionClientMessageSchema.safeParse({ type: 'session.start', options }).success).toBe(true);
  });

  it('没带分组 / 默认分组：都不带 groupId（缺省即默认分组）', () => {
    expect(sessionStartOptions({ muteOnConnect: true, video: false }, ENV)).not.toHaveProperty('groupId');
    expect(sessionStartOptions({ muteOnConnect: true, video: false, groupId: DEFAULT_SESSION_GROUP_ID }, ENV)).not.toHaveProperty('groupId');
  });

  it('其余可选项照旧：有值才带，shareFullTextWithBackground 缺省 true', () => {
    expect(sessionStartOptions({ muteOnConnect: false, video: true, memoryNamespace: 'work', shareFullTextWithBackground: false }, ENV)).toEqual({ muteOnConnect: false, video: true, memoryNamespace: 'work', ...ENV, shareFullTextWithBackground: false });
  });
});

describe('reconnectOptions：重连开的新会话沿用上一次的选项', () => {
  const previous: ConnectOptions = { muteOnConnect: true, video: true, fc: false, memoryNamespace: 'work', shareFullTextWithBackground: false, groupId: 'g1' };

  it('调用方没带的项（分组 / 记忆空间 / 工具调用 / 完整文字共享）沿用上一次；上一次没有：原样', () => {
    expect(reconnectOptions({ muteOnConnect: false, video: false }, previous)).toEqual({ ...previous, muteOnConnect: false, video: false });
    expect(reconnectOptions({ muteOnConnect: false, video: false }, undefined)).toEqual({ muteOnConnect: false, video: false });
  });

  it('调用方显式带了：听调用方的（undefined 不算带）', () => {
    expect(reconnectOptions({ muteOnConnect: false, video: false, groupId: 'g2', fc: undefined }, previous)).toEqual({ ...previous, muteOnConnect: false, video: false, groupId: 'g2' });
  });
});

describe('桌宠起的会话进默认分组', () => {
  it('connectOptionsFromPrefs 不带 groupId', () => {
    expect(connectOptionsFromPrefs({ muteOnConnect: false, fc: true, memoryNamespace: SHARED_MEMORY_NAMESPACE, shareFullTextWithBackground: true })).not.toHaveProperty('groupId');
  });
});

describe('store：connect / reconnect 的 session.start 帧', () => {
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

  it('connect 带分组 → session.start.options.groupId；「重试」式 reconnect（只带静音 / 视频）开的新会话留在原分组', async () => {
    const first = await connectAndAccept({ muteOnConnect: false, video: false, fc: true, groupId: 'g1' });
    expect(sessionStartOf(first).options.groupId).toBe('g1');
    expect(interactionClientMessageSchema.safeParse(sessionStartOf(first)).success).toBe(true);

    await useInteractionSessionStore.getState().reconnect({ muteOnConnect: true, video: false });
    const second = FakeWebSocket.instances.at(-1)!;
    expect(second).not.toBe(first);
    second.accept();
    expect(sessionStartOf(second).options).toMatchObject({ muteOnConnect: true, groupId: 'g1' });
  });

  it('默认分组开的会话：connect 与 reconnect 都不带 groupId', async () => {
    const first = await connectAndAccept({ muteOnConnect: false, video: false });
    expect(sessionStartOf(first).options).not.toHaveProperty('groupId');

    await useInteractionSessionStore.getState().reconnect({ muteOnConnect: false, video: false });
    const second = FakeWebSocket.instances.at(-1)!;
    second.accept();
    expect(sessionStartOf(second).options).not.toHaveProperty('groupId');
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
