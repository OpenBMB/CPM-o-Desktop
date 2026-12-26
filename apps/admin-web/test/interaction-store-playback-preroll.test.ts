/**
 * 实时口播开播垫量的配置接线（store/playbackPreroll.ts × store/interactionSession.ts connect × utils/audio.ts PcmPlayer）：
 * 真 store + 假 WebSocket + 假采集 + fetch 桩（按 URL 回 GET /api/v1/config/interaction），播放器用真 PcmPlayer 的子类记下构造参数与实际垫量，验证
 * - 设置里的 interaction.playbackPrerollEnabled / playbackPrerollMs 传进了播放器（开 = 毫秒 / 1000，关 = 0 收到就播）；
 * - 读失败（接口报错 / 网络抛错）退回缺省 500ms（PLAYBACK_PREROLL_SEC），会话照常开（建了 WS、没报错）；
 * - 接口一直不回：最多再等 PLAYBACK_PREROLL_CONFIG_WAIT_MS 就按缺省开，绝不挡开会话；缓存里有值（设置页读过）就用缓存；
 * - 读法与设置页 useConfig 共享缓存（queryKey ['config','interaction']）；
 * - 纯函数 playbackPrerollSecOf 的解析口径；三处缺省（core 注册表生成的 config.example.json / 播放器常量）一致。
 * 纯 Node：window / WebSocket / fetch 用桩，utils/audio 只换掉麦克风与 PcmPlayer（子类，不碰 AudioContext）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface PlayerRecord {
  options: unknown;
  /** 播放器实际采用的垫量（私有字段，测试里读出来核对缺省兜底）。 */
  prerollSec: number;
}

const fake = vi.hoisted(() => ({
  players: [] as PlayerRecord[],
  /** GET /api/v1/config/interaction 的行为。 */
  config: { mode: 'ok' as 'ok' | 'error' | 'throw' | 'hang', enabled: true as unknown, ms: 500 as unknown },
  configRequests: 0,
}));

vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  class RecordingPlayer extends actual.PcmPlayer {
    constructor(...args: ConstructorParameters<typeof actual.PcmPlayer>) {
      super(...args);
      fake.players.push({ options: args[2], prerollSec: (this as unknown as { prerollSec: number }).prerollSec });
    }
  }
  return {
    ...actual,
    sinkSelectionSupported: () => false,
    createMicCapture: vi.fn(async () => ({ readLevel: () => 0, setPaused: () => undefined, close: () => undefined, label: '', deviceId: undefined })),
    PcmPlayer: RecordingPlayer,
  };
});

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static created = 0;
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.created += 1;
  }
  send(): void {}
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

/** 服务端 GET /config/interaction 的描述（只放本用例关心的两个字段）。 */
function interactionDescriptor(enabled: unknown, ms: unknown) {
  return {
    namespace: 'interaction',
    label: '会话接入',
    version: 1,
    fields: [
      { key: 'playbackPrerollEnabled', kind: 'boolean', defaultValue: true, value: enabled, uiHint: { label: '播放前先缓冲（防卡顿）', tier: 'common' } },
      { key: 'playbackPrerollMs', kind: 'number', defaultValue: 500, value: ms, uiHint: { label: '开口缓冲时长（ms）', tier: 'common' } },
    ],
  };
}

type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;
let audio: typeof import('../src/utils/audio');
let preroll: typeof import('../src/store/playbackPreroll');
let queryClient: typeof import('../src/queryClient')['queryClient'];

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: 'test.local', search: '' },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(String(input), 'http://test.local');
    if (url.pathname === '/api/v1/config/interaction') {
      fake.configRequests += 1;
      const { mode, enabled, ms } = fake.config;
      if (mode === 'hang') return new Promise(() => undefined);
      if (mode === 'throw') throw new TypeError('Failed to fetch');
      if (mode === 'error') return { status: 500, json: async () => ({ code: 500, msg: 'config 读失败', data: null }) };
      return { status: 200, json: async () => ({ code: 0, msg: 'ok', data: interactionDescriptor(enabled, ms) }) };
    }
    return { status: 200, json: async () => ({ code: 0, msg: 'ok', data: [] }) };
  });
  audio = await import('../src/utils/audio');
  preroll = await import('../src/store/playbackPreroll');
  ({ queryClient } = await import('../src/queryClient'));
  ({ useInteractionSessionStore: store } = await import('../src/store/interactionSession'));
});

beforeEach(() => {
  vi.mocked(audio.createMicCapture).mockClear();
  fake.players.length = 0;
  fake.config = { mode: 'ok', enabled: true, ms: 500 };
  fake.configRequests = 0;
  FakeSocket.created = 0;
  queryClient.clear();
});

afterEach(() => {
  store.getState().disconnect();
  store.setState({ micDeviceId: undefined });
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

async function connect(): Promise<void> {
  await store.getState().connect({ muteOnConnect: false, video: false });
}

/** 会话开起来了：建了 WS、没报错、播放器只建了一个。 */
function expectSessionOpened(): PlayerRecord {
  expect(store.getState().error).toBeNull();
  expect(store.getState().status).toBe('connecting');
  expect(FakeSocket.created).toBe(1);
  expect(fake.players).toHaveLength(1);
  return fake.players[0]!;
}

describe('连接中挂断', () => {
  it.each([undefined, 'usb'])('旧麦克风授权迟到：释放旧采集，不覆盖新会话（设备 %s）', async (deviceId) => {
    store.setState({ micDeviceId: deviceId });
    let grant!: () => void;
    const close = vi.fn();
    vi.mocked(audio.createMicCapture).mockReturnValueOnce(new Promise((resolve) => {
      grant = () => resolve({ readLevel: () => 0, setPaused: () => undefined, close, label: 'old mic', deviceId });
    }));
    const pending = connect();
    store.getState().disconnect();
    await connect();
    const current = store.getState().micActive;
    expect(current).not.toBeNull();
    grant();
    await pending;
    expect(close).toHaveBeenCalledOnce();
    expect(store.getState().micActive).toBe(current);
    expectSessionOpened();
  });

  it('指定麦克风在挂断后才报错：不再申请系统默认设备', async () => {
    store.setState({ micDeviceId: 'usb' });
    vi.mocked(audio.createMicCapture).mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'));
    const pending = connect();
    store.getState().disconnect();
    await pending;
    expect(audio.createMicCapture).toHaveBeenCalledOnce();
    expect(store.getState().error).toBeNull();
  });

  it('麦克风已打开、仍在等开播垫量：超时后也不再建立会话', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.config.mode = 'hang';
    const pending = connect();
    await vi.advanceTimersByTimeAsync(preroll.PLAYBACK_PREROLL_CONFIG_WAIT_MS - 1);
    expect(store.getState().micActive).not.toBeNull();
    store.getState().disconnect();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(fake.players).toHaveLength(0);
    expect(FakeSocket.created).toBe(0);
  });
});

describe('开播垫量：设置值传进播放器', () => {
  it('开着 + 800ms：播放器按 0.8s 垫；读的是 [config, interaction] 缓存（与设置页 useConfig 同一份）', async () => {
    fake.config = { mode: 'ok', enabled: true, ms: 800 };
    await connect();
    const player = expectSessionOpened();
    expect(player.options).toMatchObject({ prerollSec: 0.8 }); // 另含回声消除参考抽头 onReference/onReferenceClear
    expect(player.prerollSec).toBeCloseTo(0.8);
    expect(fake.configRequests).toBe(1);
    expect(preroll.playbackPrerollSecOf(queryClient.getQueryData(['config', 'interaction']))).toBeCloseTo(0.8);
  });

  it('关掉：垫量 0（收到就播），时长那一项不管多少都不看', async () => {
    fake.config = { mode: 'ok', enabled: false, ms: 1500 };
    await connect();
    const player = expectSessionOpened();
    expect(player.options).toMatchObject({ prerollSec: 0 }); // 另含回声消除参考抽头 onReference/onReferenceClear
    expect(player.prerollSec).toBe(0);
  });

  it('每次开始会话重新读：改了设置下一次会话就用新值', async () => {
    fake.config = { mode: 'ok', enabled: true, ms: 300 };
    await connect();
    expect(fake.players.at(-1)?.prerollSec).toBeCloseTo(0.3);
    store.getState().disconnect();
    fake.config = { mode: 'ok', enabled: true, ms: 1200 };
    await connect();
    expect(fake.players.at(-1)?.prerollSec).toBeCloseTo(1.2);
    expect(fake.configRequests).toBe(2);
  });
});

describe('开播垫量：读不到绝不挡开会话', () => {
  it('接口报错：退回缺省 500ms，会话照常开', async () => {
    fake.config = { ...fake.config, mode: 'error' };
    await connect();
    const player = expectSessionOpened();
    expect(player.prerollSec).toBe(audio.PLAYBACK_PREROLL_SEC);
    expect(audio.PLAYBACK_PREROLL_SEC).toBe(0.5);
  });

  it('网络抛错：同样退回缺省 500ms，会话照常开', async () => {
    fake.config = { ...fake.config, mode: 'throw' };
    await connect();
    const player = expectSessionOpened();
    expect(player.prerollSec).toBe(audio.PLAYBACK_PREROLL_SEC);
  });

  it('接口一直不回：最多再等 PLAYBACK_PREROLL_CONFIG_WAIT_MS 就按缺省开', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fake.config = { ...fake.config, mode: 'hang' };
    let done = false;
    const pending = connect().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(preroll.PLAYBACK_PREROLL_CONFIG_WAIT_MS - 1);
    expect(done).toBe(false);
    expect(fake.players).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    const player = expectSessionOpened();
    expect(player.prerollSec).toBe(audio.PLAYBACK_PREROLL_SEC);
  });

  it('接口一直不回但缓存里有（设置页 / 上次会话读过）：用缓存的值', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    queryClient.setQueryData(['config', 'interaction'], interactionDescriptor(false, 500));
    fake.config = { ...fake.config, mode: 'hang' };
    const pending = connect();
    await vi.advanceTimersByTimeAsync(preroll.PLAYBACK_PREROLL_CONFIG_WAIT_MS);
    await pending;
    expect(expectSessionOpened().prerollSec).toBe(0);
  });
});

describe('playbackPrerollSecOf（配置描述 → 垫量秒数）', () => {
  it('开 = 毫秒 / 1000（超上限夹到 3s）；关 = 0；描述没到 / 缺键 / 值不合法 = undefined（交给播放器缺省）', () => {
    const of = preroll.playbackPrerollSecOf;
    expect(of(interactionDescriptor(true, 500))).toBe(0.5);
    expect(of(interactionDescriptor(true, 50))).toBeCloseTo(0.05);
    expect(of(interactionDescriptor(true, 9_000))).toBe(3);
    expect(of(interactionDescriptor(false, 800))).toBe(0);
    expect(of(interactionDescriptor(false, 'abc'))).toBe(0);
    expect(of(interactionDescriptor(true, 'abc'))).toBeUndefined();
    expect(of(interactionDescriptor(true, -5))).toBeUndefined();
    expect(of(interactionDescriptor(true, Number.NaN))).toBeUndefined();
    expect(of({ namespace: 'interaction', fields: [] })).toBeUndefined();
    for (const empty of [undefined, null, [], 'x', { fields: 'x' }]) expect(of(empty)).toBeUndefined();
  });

  it('缺省值三处一致：config.example.json（core 注册表生成）开 + 500ms = 播放器 PLAYBACK_PREROLL_SEC', () => {
    const example = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../docs/config.example.json'), 'utf8')) as { interaction: Record<string, unknown> };
    expect(example.interaction.playbackPrerollEnabled).toBe(true);
    expect(example.interaction.playbackPrerollMs).toBe(audio.PLAYBACK_PREROLL_SEC * 1000);
  });
});
