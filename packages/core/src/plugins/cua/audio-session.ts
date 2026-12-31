/**
 * CUA asr 路线的一条音频会话（admin-server /ws/cua 每个连接一个）：
 * worker 出 开口 / 临时字 / 定稿 → 主线程做「说话中提前规划」与执行调度。
 *
 * 提前规划（speculative）：临时字稳定（stableMs 内没变）就用它先发规划请求、只缓存不执行；
 * 判停出定稿后，只复用文字与定稿一致的提前规划（忽略首尾空白，省掉一次完整的模型往返），
 * 落空则作废提前规划、用定稿重新规划。动作一律在定稿之后才开始执行——提前的只是「想」，不是「做」。
 *
 * 新的一句定稿到来时，上一句还在执行就取消它（新指令优先）。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { CuaAudioSession, CuaEvent } from '@cpmo/protocol';
import type { CuaAsrWorkerData, CuaAsrWorkerEvent } from './asr-worker';
import type { CuaPlanStream, CuaPromptLanguage } from './planner';
import type { CuaRunner } from './runner';
import type { CuaHelperObserveResult } from './types';
import { cuaTrace } from './trace';

/** 同时在途的提前规划上限（多了只留最新的）。 */
const MAX_SPECULATIONS = 3;

const PUNCTUATION = /[\s，。！？、；：,.!?;:"'“”‘’（）()]/g;

/** 1 − 归一化编辑距离（去标点空白后比）。 */
export function textSimilarity(a: string, b: string): number {
  const x = a.replace(PUNCTUATION, '');
  const y = b.replace(PUNCTUATION, '');
  if (x === '' && y === '') return 1;
  if (x === '' || y === '') return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= y.length; j += 1) {
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - (prev[y.length] ?? 0) / Math.max(x.length, y.length);
}

export interface CuaAudioSessionDeps {
  runner: CuaRunner;
  workerData: CuaAsrWorkerData;
  /** 提示词 / 消息脚手架语言（按界面语言来；缺省 zh）。 */
  locale?: CuaPromptLanguage;
  speculative: () => boolean;
  observe: () => Promise<CuaHelperObserveResult | undefined>;
  /** 开口时拍的快照换上录屏流的最新一帧（说完那一刻的画面）；没开录屏原样返回。 */
  latestFrame?: (screen: CuaHelperObserveResult | undefined) => Promise<CuaHelperObserveResult | undefined>;
  /** 开口时触发（插件据此节流预热指令模式模型）。 */
  onSpeechStart?: () => void;
  emit: (event: CuaEvent) => void;
  /** worker 脚本（默认同目录 asr-worker.js；测试注入）。 */
  workerScript?: string;
  log?: (message: string) => void;
}

interface Speculation {
  text: string;
  /** 等屏幕快照期间就登记（断句时可能还没发出请求，命中照样等它）；closed=被丢弃。 */
  plan: Promise<CuaPlanStream | undefined>;
  stream?: CuaPlanStream;
  dropped: boolean;
}

export class CuaAsrAudioSession implements CuaAudioSession {
  private readonly worker: Worker;
  private ready = false;
  private closed = false;
  private readonly backlog: ArrayBuffer[] = [];
  private speculations: Speculation[] = [];
  /** 开口时预取的屏幕快照（提前规划与定稿规划共用）。 */
  private screen: Promise<CuaHelperObserveResult | undefined> | undefined;
  private current: { controller: AbortController; done: Promise<unknown> } | undefined;
  private speechStartedAt: number | undefined;

  constructor(private readonly deps: CuaAudioSessionDeps) {
    this.worker = new Worker(deps.workerScript ?? path.join(__dirname, 'asr-worker.js'), { workerData: deps.workerData });
    this.worker.on('message', (event: CuaAsrWorkerEvent) => this.onWorkerEvent(event));
    this.worker.on('error', (error) => this.emitError(`语音识别出错：${error.message}`));
    this.worker.on('exit', (code) => {
      if (!this.closed && code !== 0) this.emitError(`语音识别进程退出（code=${code}）`);
    });
  }

  feed(pcm16: Uint8Array): void {
    if (this.closed || pcm16.byteLength === 0) return;
    // 拷一份独立的 ArrayBuffer 转移给 worker（ws 给的 Buffer 可能是池化切片）
    const copy = new Uint8Array(pcm16.byteLength - (pcm16.byteLength % 2));
    copy.set(pcm16.subarray(0, copy.byteLength));
    if (!this.ready) {
      this.backlog.push(copy.buffer);
      if (this.backlog.length > 40) this.backlog.shift();
      return;
    }
    this.worker.postMessage({ type: 'pcm', pcm: copy.buffer }, [copy.buffer]);
  }

  text(text: string): void {
    if (this.closed) return;
    this.dispatch(text, undefined, {});
  }

  cancel(): void {
    this.current?.controller.abort();
    this.dropSpeculations();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancel();
    this.worker.postMessage({ type: 'close' });
    setTimeout(() => void this.worker.terminate(), 500).unref();
  }

  private onWorkerEvent(event: CuaAsrWorkerEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'ready':
        this.ready = true;
        for (const buffer of this.backlog.splice(0)) this.worker.postMessage({ type: 'pcm', pcm: buffer }, [buffer]);
        this.deps.emit({ type: 'cua.event', kind: 'ready', route: 'asr', ts: Date.now() });
        break;
      case 'error':
        this.emitError(event.message);
        break;
      case 'speech_start':
        this.speechStartedAt = performance.now();
        this.dropSpeculations();
        // 开口就去取屏幕快照（与说话并行；规划时直接用）。先通知插件（它会发起预取 + 预热），再拿同一份快照
        this.deps.onSpeechStart?.();
        this.screen = this.deps.observe().catch(() => undefined);
        this.deps.emit({ type: 'cua.event', kind: 'speech_start', route: 'asr', ts: Date.now() });
        break;
      case 'partial':
        this.deps.emit({ type: 'cua.event', kind: 'partial', route: 'asr', text: event.text, ts: Date.now() });
        if (event.stable && this.deps.speculative()) this.speculate(event.text);
        break;
      case 'early':
        cuaTrace('early_recv', event.text);
        // 尾部短静音的提前定稿：与最终结果几乎总是同一句，提前规划命中率远高于流式临时字
        this.deps.emit({ type: 'cua.event', kind: 'partial', route: 'asr', text: event.text, ts: Date.now() });
        if (this.deps.speculative()) this.speculate(event.text);
        break;
      case 'endpoint':
        cuaTrace('endpoint_recv', `reusedEarly=${event.reusedEarly}`);
        if (event.text.trim() === '') {
          this.dropSpeculations();
          break;
        }
        this.onEndpoint(event.text, event.asrMs, event.quietMs + event.asrMs);
        break;
      default:
        break;
    }
  }

  private speculate(text: string): void {
    if (this.speculations.some((item) => item.text === text)) return;
    const screenPromise = this.screen ?? Promise.resolve(undefined);
    const item: Speculation = { text, dropped: false, plan: Promise.resolve(undefined) };
    item.plan = screenPromise.then((screen) => this.latest(screen)).then((screen) => {
      if (this.closed || item.dropped) return undefined;
      item.stream = this.deps.runner.startPlan(text, screen, { locale: this.deps.locale ?? 'zh' });
      return item.stream;
    });
    this.speculations.push(item);
    while (this.speculations.length > MAX_SPECULATIONS) this.discard(this.speculations.shift());
  }

  private latest(screen: CuaHelperObserveResult | undefined): Promise<CuaHelperObserveResult | undefined> {
    if (this.deps.latestFrame === undefined) return Promise.resolve(screen);
    cuaTrace('frame_start', `screenReady=${screen !== undefined}`);
    return this.deps.latestFrame(screen).catch(() => screen).then((value) => {
      cuaTrace('frame_end');
      return value;
    });
  }

    private discard(item: Speculation | undefined): void {
    if (item === undefined) return;
    item.dropped = true;
    item.stream?.abort();
  }

  private dropSpeculations(): void {
    for (const item of this.speculations.splice(0)) this.discard(item);
  }

  /** endpointMs：说完 → 定稿（断句静音 + 定稿解码）。 */
  private onEndpoint(finalText: string, asrMs: number, endpointMs: number): void {
    // 一个数字、小数点或否定词就能改变操作。只忽略首尾空白，保留指令内部的所有字符。
    const command = finalText.trim();
    let hit: Speculation | undefined;
    for (let i = this.speculations.length - 1; i >= 0; i -= 1) {
      const item = this.speculations[i];
      if (item !== undefined && item.text.trim() === command && item.stream?.error === undefined) {
        hit = item;
        break;
      }
    }
    for (const item of this.speculations.splice(0)) if (item !== hit) this.discard(item);
    this.dispatch(finalText, hit?.plan, { asrMs, endpointMs, speculativeHit: hit !== undefined });
  }

  private dispatch(command: string, planPromise: Promise<CuaPlanStream | undefined> | undefined, timing: { asrMs?: number; endpointMs?: number; speculativeHit?: boolean }): void {
    // 新指令优先：上一句还在做就停下
    this.current?.controller.abort();
    const controller = new AbortController();
    const screenPromise = this.screen;
    this.screen = undefined;
    const run = async (): Promise<void> => {
      const plan = planPromise !== undefined ? await planPromise : undefined;
      if (planPromise !== undefined && plan === undefined) timing = { ...timing, speculativeHit: false };
      const screen = plan === undefined ? await this.latest(await (screenPromise ?? Promise.resolve(undefined))) : undefined;
      await this.deps.runner.run({
        commandId: `cmd_${randomUUID().slice(0, 8)}`,
        route: 'asr',
        command,
        locale: this.deps.locale ?? 'zh',
        ...(plan !== undefined ? { plan } : {}),
        ...(screen !== undefined ? { screen } : {}),
        emit: this.deps.emit,
        signal: controller.signal,
        timing,
      });
    };
    const done = run().catch((error: unknown) => this.emitError(`执行出错：${String(error instanceof Error ? error.message : error)}`));
    this.current = { controller, done };
  }

  private emitError(message: string): void {
    this.deps.log?.(`[cua] ${message}`);
    this.deps.emit({ type: 'cua.event', kind: 'error', route: 'asr', message, ts: Date.now() });
  }
}
