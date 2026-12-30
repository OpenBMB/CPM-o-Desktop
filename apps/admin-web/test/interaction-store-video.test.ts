/**
 * 会话 store 的视频采集（store/interactionSession.ts × utils/videoCompositor × utils/frameClock）：
 * 真 store + 假 WebSocket + 假采集 + 假 mediaDevices / DOM，逐块推上行音频，验证
 * - 屏幕+摄像头：先弹屏幕选择再开摄像头（WebKit 要在用户手势里直接调 getDisplayMedia）；预览是合成画布的流；
 * - 抓帧锁相：每个 unit 一帧，帧排在凑满该 unit 的那块 audio.chunk 前面（unit.tick 带 audioSeq / pendingSamples）；
 * - 退化：屏幕共享被停 → 只剩摄像头（不重开摄像头）；画中画里摄像头断开 → 只剩屏幕并发 camera.off；摄像头打不开 → 只共享屏幕并提示；
 * - 关画面（video 模式）：下一块就换黑帧，之后照同一节奏发黑帧。
 * 纯 Node：window / WebSocket / fetch / navigator / document 用桩，antd message 记成数组。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  onChunk: null as null | ((pcm16: Int16Array) => void),
  toasts: [] as Array<[string, string]>,
  calls: [] as string[],
  cameraFails: false,
  /** 让假摄像头按浏览器真实形状抛 DOMException（name 决定归类）；null = 不按这条路失败。 */
  cameraFailsAs: null as string | null,
}));

vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  return {
    ...actual,
    sinkSelectionSupported: () => false,
    createMicCapture: async (onChunk: (pcm16: Int16Array) => void) => {
      fake.onChunk = onChunk;
      return { readLevel: () => 0.2, close: () => undefined, label: 'mic', deviceId: undefined };
    },
    PcmPlayer: class {
      enqueue(): void {}
      clear(): boolean {
        return false;
      }
      outputLevel(): number {
        return 0;
      }
      isPlaying(): boolean {
        return false;
      }
      close(): void {}
      async setSinkId(): Promise<void> {}
    },
  };
});

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  const record = (kind: string) => (text: unknown) => {
    fake.toasts.push([kind, String(text)]);
    return Promise.resolve(true);
  };
  return { ...actual, message: { warning: record('warning'), error: record('error'), success: record('success'), info: record('info') } };
});

class FakeTrack {
  enabled = true;
  stopped = false;
  onended: (() => void) | null = null;
  constructor(readonly name: string, readonly width: number, readonly height: number) {}
  stop(): void {
    this.stopped = true;
  }
  /** 模拟浏览器原生「停止共享」/ 拔掉设备。 */
  end(): void {
    this.stopped = true;
    this.onended?.();
  }
}

class FakeStream {
  constructor(readonly track: FakeTrack) {}
  getTracks(): FakeTrack[] {
    return [this.track];
  }
  getVideoTracks(): FakeTrack[] {
    return [this.track];
  }
}

/** 假 <video>：videoWidth/Height 跟着绑的流走。 */
function fakeVideoElement() {
  return {
    muted: false,
    playsInline: false,
    srcObject: null as FakeStream | null,
    get videoWidth() {
      return this.srcObject?.track.width ?? 0;
    },
    get videoHeight() {
      return this.srcObject?.track.height ?? 0;
    },
    play: () => Promise.resolve(),
  };
}

/** 假 canvas：toDataURL 把「这一帧画了哪些源」编进 base64，便于断言帧内容。 */
function fakeCanvas() {
  const drawn: string[] = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      fillStyle: '',
      font: '',
      textBaseline: '',
      measureText: (text: string) => ({ width: text.length * 10 }),
      fillText: () => undefined,
      fillRect: () => undefined,
      // 从 (0,0) 画主画面 = 新的一帧（预览重画与抓帧共用一块画布，只认最后一帧）。
      // 源是另一块假画布（帧尺寸锁：画面尺寸变了，抓帧画布等比缩进锁定尺寸的输出画布）：照搬它画了什么
      drawImage: (source: { srcObject?: FakeStream | null; drawn?: string[] }, x: number, y: number) => {
        if (source.drawn !== undefined) {
          drawn.length = 0;
          drawn.push(...source.drawn);
          return;
        }
        if (x === 0 && y === 0) drawn.length = 0;
        drawn.push(source.srcObject?.track.name ?? '?');
      },
    }),
    drawn,
    toDataURL: () => {
      const content = drawn.splice(0).join('+') || 'black';
      return `data:image/jpeg;base64,${btoa(content)}`;
    },
    captureStream: () => new FakeStream(new FakeTrack('preview', 1280, 720)),
  };
  return canvas;
}

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.OPEN;
  sent: Array<{ type: string; seq?: number; jpeg?: string; source?: string; action?: string }> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as { type: string });
  }
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

const CHUNK = 2_048;
type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;
let getVideoStream: typeof import('../src/store/interactionSession')['getVideoStream'];
let chatWords: import('../src/i18n/messages').Messages['chat'];
let screenTrack: FakeTrack;
let cameraTrack: FakeTrack;

function push(frame: Record<string, unknown>): void {
  FakeSocket.last?.onmessage?.({ data: JSON.stringify(frame) });
}
function pushChunk(): void {
  fake.onChunk?.(new Int16Array(CHUNK));
}
const sent = () => FakeSocket.last?.sent ?? [];
const frameContent = (frame: { jpeg?: string }) => atob(frame.jpeg ?? '');
/** 上行序列里 seq 号 audio.chunk 的前一条。 */
function beforeChunk(seq: number) {
  const list = sent();
  const index = list.findIndex((frame) => frame.type === 'audio.chunk' && frame.seq === seq);
  return index > 0 ? list[index - 1] : undefined;
}
function lastChunkSeq(): number {
  return sent().filter((frame) => frame.type === 'audio.chunk').at(-1)?.seq ?? -1;
}

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: 'test.local', hostname: 'test.local', search: '' },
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => (tag === 'canvas' ? fakeCanvas() : fakeVideoElement()),
  });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('navigator', {
    language: 'zh-CN',
    languages: ['zh-CN'],
    mediaDevices: {
      getDisplayMedia: async () => {
        fake.calls.push('getDisplayMedia');
        screenTrack = new FakeTrack('screen', 2880, 1800);
        return new FakeStream(screenTrack);
      },
      getUserMedia: async (constraints: { video?: unknown }) => {
        fake.calls.push(`getUserMedia:${JSON.stringify(constraints.video)}`);
        if (fake.cameraFailsAs !== null) throw new DOMException('camera unavailable', fake.cameraFailsAs);
        if (fake.cameraFails) throw new Error('Permission denied');
        cameraTrack = new FakeTrack('camera', 640, 480);
        return new FakeStream(cameraTrack);
      },
      enumerateDevices: async () => [{ kind: 'videoinput', deviceId: 'cam-1', label: 'FaceTime', groupId: 'g' }],
      addEventListener: () => undefined,
    },
  });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', async () => ({ status: 200, json: async () => ({ code: 0, msg: 'ok', data: [] }) }));
  ({ useInteractionSessionStore: store, getVideoStream } = await import('../src/store/interactionSession'));
  const { getMessages } = await import('../src/i18n/messages');
  const { useLocaleStore } = await import('../src/i18n/locale');
  chatWords = getMessages(useLocaleStore.getState().locale).chat;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('屏幕 + 摄像头画中画', () => {
  it('先弹屏幕选择再开摄像头；来源 screen_camera，预览是合成画布的流', async () => {
    await store.getState().openScreenWithCamera();
    expect(fake.calls[0]).toBe('getDisplayMedia');
    expect(fake.calls[1]).toMatch(/^getUserMedia:.*"width":\{"ideal":640\}/);
    expect(store.getState().videoSource).toBe('screen_camera');
    expect((getVideoStream() as unknown as FakeStream | null)?.track.name).toBe('preview');
  });

  it('连上之后：第一块之前先发一帧合成画面；每个 unit 一帧，排在凑满该 unit 的那一块前面', async () => {
    await store.getState().connect({ muteOnConnect: false, video: true });
    FakeSocket.last?.onopen?.();
    push({ type: 'session.state', active: true, muted: false, mediaMode: 'video' });
    pushChunk(); // seq 0
    const first = beforeChunk(0);
    expect(first?.type).toBe('video.frame');
    expect(first?.source).toBe('screen_camera');
    expect(frameContent(first ?? {})).toBe('screen+camera');
    for (let index = 1; index <= 7; index += 1) pushChunk(); // seq 1..7：core 在 seq 7 切出第一个 unit（16384 → 余 384）
    push({ type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: 1, audioSeq: 7, pendingSamples: 384 });
    for (let index = 0; index < 8; index += 1) pushChunk(); // seq 8..15：还差 15616 → 第 15 块凑满
    const frames = sent().filter((frame) => frame.type === 'video.frame');
    expect(beforeChunk(15)?.type).toBe('video.frame');
    for (const seq of [8, 9, 10, 11, 12, 13, 14]) expect(beforeChunk(seq)?.type).toBe('audio.chunk');
    // 按切点外推下一帧（tick 还没到也不掉）：16000 − (16384 − 15616) = 15232 → 再 8 块（第 23 块）
    for (let index = 0; index < 8; index += 1) pushChunk();
    expect(beforeChunk(23)?.type).toBe('video.frame');
    expect(sent().filter((frame) => frame.type === 'video.frame').length).toBe(frames.length + 1);
  });

  it('记忆切换暂停两路采集与上行，恢复后的第一块携带新画面，不补发暂停期间输入', () => {
    const preview = getVideoStream() as unknown as FakeStream;
    const before = sent().length;
    const previousSeq = lastChunkSeq();
    push({ type: 'session.state', active: true, switching: true, muted: false, mediaMode: 'video' });
    expect(screenTrack.enabled).toBe(false);
    expect(cameraTrack.enabled).toBe(false);
    expect(preview.track.enabled).toBe(false);
    for (let index = 0; index < 20; index += 1) pushChunk();
    expect(sent()).toHaveLength(before);
    push({ type: 'session.state', active: true, switching: false, muted: false, mediaMode: 'video' });
    expect(screenTrack.enabled).toBe(true);
    expect(cameraTrack.enabled).toBe(true);
    expect(preview.track.enabled).toBe(true);
    expect(screenTrack.stopped || cameraTrack.stopped).toBe(false);
    pushChunk();
    expect(lastChunkSeq()).toBe(previousSeq + 1);
    expect(frameContent(beforeChunk(lastChunkSeq()) ?? {})).toBe('screen+camera');
    expect(sent()).toHaveLength(before + 2);
  });

  it('切换期间完成的视频源加载也保持暂停，恢复后两路正常出图', async () => {
    push({ type: 'session.state', active: true, switching: true, muted: false, mediaMode: 'video' });
    await store.getState().openScreenWithCamera();
    expect(screenTrack.enabled).toBe(false);
    expect(cameraTrack.enabled).toBe(false);
    expect((getVideoStream() as unknown as FakeStream).track.enabled).toBe(false);
    push({ type: 'session.state', active: true, switching: false, muted: false, mediaMode: 'video' });
    pushChunk();
    expect(screenTrack.enabled && cameraTrack.enabled).toBe(true);
    expect(frameContent(beforeChunk(lastChunkSeq()) ?? {})).toBe('screen+camera');
  });

  it('屏幕共享被停：退化成只剩摄像头（不重开摄像头），下一块就换上摄像头画面', () => {
    const before = fake.calls.length;
    screenTrack.end();
    expect(store.getState().videoSource).toBe('camera');
    expect(cameraTrack.stopped).toBe(false);
    expect(fake.calls.length).toBe(before);
    pushChunk();
    const frame = beforeChunk(lastChunkSeq());
    expect(frame?.source).toBe('camera');
    expect(frameContent(frame ?? {})).toBe('camera');
    expect(fake.toasts.at(-1)?.[0]).toBe('info');
  });

  it('画中画里摄像头断开：只剩屏幕，发 camera.off', async () => {
    await store.getState().openScreenWithCamera();
    expect(store.getState().videoSource).toBe('screen_camera');
    cameraTrack.end();
    expect(store.getState().videoSource).toBe('screen');
    expect(screenTrack.stopped).toBe(false);
    expect(sent().at(-1)).toEqual({ type: 'control', action: 'camera.off' });
    pushChunk();
    expect(frameContent(beforeChunk(lastChunkSeq()) ?? {})).toBe('screen');
  });

  it('摄像头打不开：先只共享屏幕并提示，提示里是本地化的短原因（不是英文 DOMException 原文），同时留下可指路的机器码', async () => {
    fake.cameraFails = true;
    await store.getState().openScreenWithCamera();
    fake.cameraFails = false;
    expect(store.getState().videoSource).toBe('screen');
    const toast = fake.toasts.at(-1);
    expect(toast?.[0]).toBe('warning');
    expect(toast?.[1]).toBe(chatWords.videoToast.cameraFailedScreenOnly(chatWords.cameraTrouble.reason.failed));
    expect(toast?.[1]).not.toContain('Permission denied');
    expect(store.getState().cameraTrouble?.code).toBe('camera-failed');
    store.getState().dismissCameraTrouble();
  });

  it('关画面（video 模式）：下一块就换黑帧，之后照同一节奏发黑帧', () => {
    store.getState().closeVideo();
    expect(store.getState().videoSource).toBeNull();
    expect(screenTrack.stopped).toBe(true);
    pushChunk();
    const frame = beforeChunk(lastChunkSeq());
    expect(frame?.type).toBe('video.frame');
    expect(frameContent(frame ?? {})).toBe('black');
    const blackBefore = sent().filter((item) => item.type === 'video.frame').length;
    for (let index = 0; index < 16; index += 1) pushChunk();
    const blackAfter = sent().filter((item) => item.type === 'video.frame').length;
    expect(blackAfter - blackBefore).toBeGreaterThanOrEqual(1);
    expect(blackAfter - blackBefore).toBeLessThanOrEqual(3);
    store.getState().disconnect();
  });
});

/**
 * 摄像头打不开（单路）：以前只弹一条 3 秒的 toast、原文甩一句英文 DOMException 就收手，用户点一次按钮撞一次墙
 * （macOS 上权限被系统拒过一次就不再弹授权窗，怎么点都一样）。现在按 name 归类成机器码存进 state，
 * 界面据此常驻指路——权限被拒才给「打开摄像头权限设置」按钮，其余几类各说各的下一步。
 */
describe('摄像头打不开：留下能指路的机器码', () => {
  const tryOpen = async (name: string | null): Promise<void> => {
    fake.cameraFailsAs = name;
    await store.getState().openCamera();
    fake.cameraFailsAs = null;
  };

  it('权限被拒（NotAllowedError）：记 camera-denied，画面没开；不再弹那条转瞬即逝的 toast', async () => {
    const before = fake.toasts.length;
    await tryOpen('NotAllowedError');
    expect(store.getState().videoSource).toBeNull();
    expect(store.getState().cameraTrouble?.code).toBe('camera-denied');
    // 单路摄像头这条路不再弹 toast：常驻通知（CameraTroubleNotice）接手，留得住也点得着
    expect(fake.toasts.length).toBe(before);
  });

  it('同一种失败再来一次：seq 前移（用户再点一次按钮，提示要重新出来，不能静默）', async () => {
    const first = store.getState().cameraTrouble?.seq ?? 0;
    await tryOpen('NotAllowedError');
    expect(store.getState().cameraTrouble).toEqual({ code: 'camera-denied', seq: first + 1 });
  });

  it('其余几类各自成码：没摄像头 / 被别的程序占着 / 选中的设备没了', async () => {
    for (const [name, code] of [
      ['NotFoundError', 'camera-missing'],
      ['NotReadableError', 'camera-busy'],
      ['OverconstrainedError', 'camera-constraint'],
    ] as const) {
      await tryOpen(name);
      expect(store.getState().cameraTrouble?.code, name).toBe(code);
    }
  });

  it('用户关掉提示、或摄像头终于开起来了：机器码清空', async () => {
    await tryOpen('NotAllowedError');
    store.getState().dismissCameraTrouble();
    expect(store.getState().cameraTrouble).toBeNull();
    await tryOpen('NotFoundError');
    expect(store.getState().cameraTrouble).not.toBeNull();
    await tryOpen(null);
    expect(store.getState().videoSource).toBe('camera');
    expect(store.getState().cameraTrouble).toBeNull();
    store.getState().closeVideo();
  });
});

it('单路摄像头优先请求 720p，保留设备选择，也接受 640×480 回退', async () => {
  const capture = vi.spyOn(navigator.mediaDevices, 'getUserMedia');
  const size = { width: { ideal: 1280 }, height: { ideal: 720 } };
  try {
    await store.getState().openCamera();
    expect(capture).toHaveBeenLastCalledWith({ video: size });
    expect(store.getState().videoSource).toBe('camera');
    await store.getState().openCamera('cam-1');
    expect(capture).toHaveBeenLastCalledWith({ video: { ...size, deviceId: { exact: 'cam-1' } } });
  } finally {
    capture.mockRestore();
    store.getState().closeVideo();
  }
});

describe('cua surface（桌宠「指令操作」O5 路线）', () => {
  it('浏览器侧不发任何 video.frame：屏幕帧由 core 的 cua 视频帧泵供给，黑帧占位会把真画面顶掉', async () => {
    await store.getState().connect({ muteOnConnect: false, video: true, surface: 'cua' });
    FakeSocket.last?.onopen?.();
    push({ type: 'session.state', active: true, muted: false, mediaMode: 'video', surface: 'cua' });
    expect(store.getState().session?.surface).toBe('cua');
    const before = sent().length;
    for (let index = 0; index < 20; index += 1) pushChunk();
    const after = sent().slice(before);
    expect(after.filter((frame) => frame.type === 'video.frame')).toEqual([]);
    expect(after.filter((frame) => frame.type === 'audio.chunk')).toHaveLength(20);
    store.getState().disconnect();
  });
});
