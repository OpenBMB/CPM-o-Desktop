/**
 * 声纹门（SpeakerGate）：持有会话级中心向量，按余弦相似度决定 enroll/pass/reject/skip。
 *
 * 移植自 Go 版 agent-service 的 internal/speakerlock/gate.go（判定逻辑逐条对应，
 * 单测见 test/speaker-lock-gate.test.ts，用例也是从 gate_test.go 移植的）。无 mutex：主线程串行调用。
 *
 * 为什么有「预热期」：对 CAM++ 中心向量的余弦分数强烈依赖两边各有多少音频——Go 侧实测同一个人
 * 1.0s 探测音频对 2.5s 中心向量只得 0.23–0.42，对 10s 中心向量得 0.73。所以中心向量积累不到
 * trustEnrollSec 之前，低分不能拦人，也不能据此决定谁可以混入中心向量（否则主人自己的早期低分
 * 永远混不进去，门永远走不出预热）。
 */

export type SpeakerMode = 'off' | 'observe' | 'enforce';
export type SpeakerDecision = 'enroll' | 'pass' | 'reject' | 'skip' | 'unavailable';

export interface SpeakerGateConfig {
  mode: SpeakerMode;
  acceptThreshold: number;
  rejectThreshold: number;
  minEnrollSec: number;
  maxEnrollSec: number;
  minScoreSec: number;
  earlyScoreSec: number;
  trustEnrollSec: number;
}

export interface SpeakerResult {
  mode: SpeakerMode;
  decision: SpeakerDecision;
  reason: string;
  score: number;
  hasScore: boolean;
  durationSec: number;
  enrolledSec: number;
}

/** 账号级声纹注入的来源标记：冻结、不再混合、不会被首句注册覆盖。 */
export const SPEAKER_SOURCE_USER = 'user';

const DEFAULTS: SpeakerGateConfig = {
  mode: 'off',
  acceptThreshold: 0.35,
  rejectThreshold: 0.25,
  minEnrollSec: 2.0,
  maxEnrollSec: 10.0,
  minScoreSec: 0.5,
  earlyScoreSec: 2.0,
  trustEnrollSec: 6.0,
};

/** 硬拒绝：只有 enforce 模式下的 reject 才拦截；observe 的 reject 只记录。 */
export function isHardReject(result: SpeakerResult): boolean {
  return result.mode === 'enforce' && result.decision === 'reject';
}

export function l2Normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) sum += (v[i] ?? 0) ** 2;
  const norm = Math.sqrt(sum);
  if (norm <= 1e-12) return v;
  const out = new Float32Array(v.length);
  const inv = 1 / norm;
  for (let i = 0; i < v.length; i += 1) out[i] = (v[i] ?? 0) * inv;
  return out;
}

/** 余弦相似度（两侧均须已 L2 归一化 → 点积即是）。 */
function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

export class SpeakerGate {
  private mode: SpeakerMode;
  private acceptThreshold: number;
  private rejectThreshold: number;
  private readonly minEnrollSec: number;
  private readonly maxEnrollSec: number;
  private readonly minScoreSec: number;
  private earlyScoreSec: number;
  private trustEnrollSec: number;

  /** 会话级中心向量（L2 归一化），undefined = 尚未注册。 */
  private centroid: Float32Array | undefined = undefined;
  private enrolledSec = 0;
  /** SPEAKER_SOURCE_USER = 账号级声纹注入；空串 = 会话首句隐式注册。 */
  private source = '';

  constructor(config: Partial<SpeakerGateConfig> = {}) {
    const c = { ...DEFAULTS, ...config };
    this.mode = c.mode;
    this.acceptThreshold = c.acceptThreshold;
    this.rejectThreshold = Math.min(c.rejectThreshold, this.acceptThreshold);
    this.minEnrollSec = c.minEnrollSec;
    this.maxEnrollSec = Math.max(c.maxEnrollSec, c.minEnrollSec);
    this.minScoreSec = c.minScoreSec;
    this.earlyScoreSec = Math.max(c.earlyScoreSec, c.minScoreSec);
    this.trustEnrollSec = c.trustEnrollSec;
  }

  /** 运行时可热改的参数（不动中心向量——改设置不该让用户重新注册）。 */
  configure(config: Partial<Pick<SpeakerGateConfig, 'mode' | 'acceptThreshold' | 'rejectThreshold' | 'trustEnrollSec' | 'earlyScoreSec'>>): void {
    if (config.mode !== undefined) this.mode = config.mode;
    if (config.acceptThreshold !== undefined && config.acceptThreshold > 0 && config.acceptThreshold < 1)
      this.acceptThreshold = config.acceptThreshold;
    if (config.rejectThreshold !== undefined && config.rejectThreshold > 0 && config.rejectThreshold < 1)
      this.rejectThreshold = Math.min(config.rejectThreshold, this.acceptThreshold);
    if (config.trustEnrollSec !== undefined && config.trustEnrollSec > 0) this.trustEnrollSec = config.trustEnrollSec;
    if (config.earlyScoreSec !== undefined && config.earlyScoreSec > 0)
      this.earlyScoreSec = Math.max(config.earlyScoreSec, this.minScoreSec);
  }

  get currentMode(): SpeakerMode {
    return this.mode;
  }

  /** 是否已有中心向量（首句注册或账号声纹注入）。 */
  get enrolled(): boolean {
    return this.centroid !== undefined;
  }

  /** 中心向量背后积累的音频时长（秒）。 */
  get enrolledSeconds(): number {
    return this.enrolledSec;
  }

  /** 中心向量来源：SPEAKER_SOURCE_USER 或 ''（会话首句）。 */
  get centroidSource(): string {
    return this.source;
  }

  /** 提前打分所需的 PCM16 字节数（16kHz mono）。 */
  get earlyScoreBytes(): number {
    return Math.round(this.earlyScoreSec * 16_000 * 2);
  }

  /**
   * 注入账号级声纹：替换会话注册并冻结（不再混合）。enrolledSec 至少抬到 trustEnrollSec——
   * 用户主动录的声纹立即可信，不走预热（与 Go 版 Seed 一致）。
   */
  seed(centroid: Float32Array, enrolledSec: number): void {
    this.centroid = l2Normalize(new Float32Array(centroid));
    this.enrolledSec = Math.max(enrolledSec, this.trustEnrollSec);
    this.source = SPEAKER_SOURCE_USER;
  }

  /** 清空注册（含账号声纹），回到未注册态。 */
  resetEnrollment(): void {
    this.centroid = undefined;
    this.enrolledSec = 0;
    this.source = '';
  }

  /** 只清账号级声纹（会话首句注册保留）。 */
  clearUserVoiceprint(): void {
    if (this.source === SPEAKER_SOURCE_USER) this.resetEnrollment();
  }

  decide(embedding: Float32Array | null, durationSec: number, allowEnroll: boolean): SpeakerResult {
    const done = (decision: SpeakerDecision, reason: string, score = 0, hasScore = false): SpeakerResult => ({
      mode: this.mode,
      decision,
      reason,
      score,
      hasScore,
      durationSec,
      enrolledSec: this.enrolledSec,
    });

    if (this.mode !== 'observe' && this.mode !== 'enforce') return done('skip', 'mode_off');
    if (durationSec < this.minScoreSec) return done('skip', 'too_short_to_score');
    if (embedding === null || embedding.length === 0) return done('unavailable', 'no_embedding');

    // CAM++ 输出未归一化（范数约 11–13）：打分与混入前先归一化，否则分数被范数放大、越过阈值，混入时也压过时长权重。
    const unit = l2Normalize(new Float32Array(embedding));

    if (this.centroid === undefined) {
      if (!allowEnroll) return done('skip', 'enroll_not_allowed');
      if (durationSec < this.minEnrollSec) return done('skip', 'too_short_to_enroll');
      this.centroid = unit;
      this.enrolledSec = Math.min(durationSec, this.maxEnrollSec);
      return done('enroll', 'first_utterance');
    }

    const score = cosine(unit, this.centroid);
    if (!Number.isFinite(score)) return done('unavailable', 'non_finite_score');

    if (score >= this.acceptThreshold) {
      if (allowEnroll && this.source !== SPEAKER_SOURCE_USER) this.blend(unit, durationSec);
      return done('pass', 'match', score, true);
    }

    // 预热期：中心向量积累不足，分数更多反映样本量而非说话人身份，既不拦人也不据分数决定混不混。
    // 代价是开头几秒里的第二个说话人也会被混进去；受不了这个的场景用账号级声纹（seed），跳过预热且永不混合。
    if (this.enrolledSec < this.trustEnrollSec) {
      if (allowEnroll && this.source !== SPEAKER_SOURCE_USER) this.blend(unit, durationSec);
      if (score <= this.rejectThreshold) return done('pass', 'warmup', score, true);
      return done('pass', 'uncertain', score, true);
    }

    if (score <= this.rejectThreshold) return done('reject', 'mismatch', score, true);
    // 可信中心向量：「不确定」放行但不混入，免得污染
    return done('pass', 'uncertain', score, true);
  }

  /** 按时长加权混入中心向量；embedding 须已 L2 归一化。 */
  private blend(embedding: Float32Array, duration: number): void {
    if (this.enrolledSec >= this.maxEnrollSec || this.centroid === undefined) return;
    const weight = Math.min(duration, this.maxEnrollSec);
    const blended = new Float32Array(this.centroid.length);
    for (let i = 0; i < this.centroid.length; i += 1) {
      blended[i] = (this.centroid[i] ?? 0) * this.enrolledSec + (embedding[i] ?? 0) * weight;
    }
    this.centroid = l2Normalize(blended);
    this.enrolledSec = Math.min(this.enrolledSec + weight, this.maxEnrollSec);
  }
}
