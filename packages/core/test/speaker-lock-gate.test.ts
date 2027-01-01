/**
 * 声纹门 SpeakerGate 单测：用例从 Go 版 speakerlock/gate_test.go 移植（去掉 RMS / 字节换算等 Go 侧独有的）。
 * 向量用 4 维单位向量：正交 = 完全不像（cos 0），同向 = 同一个人（cos 1）。
 */
import { describe, expect, it } from 'vitest';
import { SPEAKER_SOURCE_USER, SpeakerGate, isHardReject, l2Normalize } from '../src/plugins/speaker-lock/gate';

function vec(...values: number[]): Float32Array {
  return l2Normalize(new Float32Array(values));
}

describe('speaker-lock / SpeakerGate', () => {
  it('off 模式：skip(mode_off)，不注册', () => {
    const gate = new SpeakerGate({ mode: 'off' });
    const result = gate.decide(vec(1, 0, 0, 0), 3, true);
    expect(result).toMatchObject({ decision: 'skip', reason: 'mode_off', hasScore: false });
    expect(gate.enrolled).toBe(false);
  });

  it('首句够长 → enroll(first_utterance)；太短 → skip(too_short_to_enroll)', () => {
    const gate = new SpeakerGate({ mode: 'enforce', minEnrollSec: 1.5, minScoreSec: 0.5 });
    expect(gate.decide(vec(1, 0, 0, 0), 1.0, true)).toMatchObject({ decision: 'skip', reason: 'too_short_to_enroll' });
    expect(gate.enrolled).toBe(false);
    expect(gate.decide(vec(1, 0, 0, 0), 3, true)).toMatchObject({ decision: 'enroll', reason: 'first_utterance' });
    expect(gate.enrolled).toBe(true);
    expect(gate.enrolledSeconds).toBe(3);
  });

  it('默认参数下 2.0–3.5s 的普通一句话都能完成注册（门不能静默永不上膛）', () => {
    for (const duration of [2.0, 2.5, 3.0, 3.5]) {
      const gate = new SpeakerGate({ mode: 'enforce' });
      expect(gate.decide(vec(1, 0, 0, 0), duration, true).decision, `dur=${duration}`).toBe('enroll');
    }
  });

  it('太短不打分 / 没有嵌入不可用 / 不允许注册时跳过', () => {
    const gate = new SpeakerGate({ mode: 'enforce', minScoreSec: 0.5 });
    expect(gate.decide(vec(1, 0, 0, 0), 0.3, true)).toMatchObject({ decision: 'skip', reason: 'too_short_to_score' });
    expect(gate.decide(null, 3, true)).toMatchObject({ decision: 'unavailable', reason: 'no_embedding' });
    expect(gate.decide(new Float32Array(0), 3, true)).toMatchObject({ decision: 'unavailable', reason: 'no_embedding' });
    expect(gate.decide(vec(1, 0, 0, 0), 3, false)).toMatchObject({ decision: 'skip', reason: 'enroll_not_allowed' });
    expect(gate.enrolled).toBe(false);
  });

  it('可信后：同一个人 pass(match)，另一个人 reject(mismatch) 且是硬拒绝', () => {
    const gate = new SpeakerGate({ mode: 'enforce', acceptThreshold: 0.35, rejectThreshold: 0.25, minEnrollSec: 1.5, minScoreSec: 0.5, trustEnrollSec: 1 });
    gate.decide(vec(1, 0, 0, 0), 3, true);
    const pass = gate.decide(vec(1, 0, 0, 0), 2, true);
    expect(pass).toMatchObject({ decision: 'pass', reason: 'match', hasScore: true });
    expect(pass.score).toBeGreaterThan(0.99);
    const reject = gate.decide(vec(0, 1, 0, 0), 2, true);
    expect(reject).toMatchObject({ decision: 'reject', reason: 'mismatch', hasScore: true });
    expect(isHardReject(reject)).toBe(true);
  });

  it('未归一化的嵌入（CAM++ 原始输出范数约 11–13）按真实余弦打分：另一个人不能靠范数越过阈值', () => {
    const gate = new SpeakerGate({ mode: 'enforce', acceptThreshold: 0.35, rejectThreshold: 0.25, minEnrollSec: 1.5, trustEnrollSec: 1 });
    gate.decide(new Float32Array([12, 0, 0, 0]), 3, true);

    const other = gate.decide(new Float32Array([2.2, 10.8, 0, 0]), 2, false); // 范数 ≈ 11.02，cos ≈ 0.20
    expect(other.score).toBeCloseTo(2.2 / Math.hypot(2.2, 10.8), 5);
    expect(other).toMatchObject({ decision: 'reject', reason: 'mismatch', hasScore: true });
    expect(isHardReject(other)).toBe(true);

    const owner = gate.decide(new Float32Array([6, 0, 10.4, 0]), 2, false); // 范数 ≈ 12.01，cos ≈ 0.50
    expect(owner.score).toBeCloseTo(6 / Math.hypot(6, 10.4), 5);
    expect(owner).toMatchObject({ decision: 'pass', reason: 'match' });
  });

  it('未归一化的嵌入混入中心向量时只按时长加权，不按范数加权', () => {
    const gate = new SpeakerGate({ mode: 'enforce', minEnrollSec: 1.5, maxEnrollSec: 10, trustEnrollSec: 6 });
    gate.decide(new Float32Array([12, 0, 0, 0]), 3, true);
    gate.decide(new Float32Array([0, 12, 0, 0]), 4, true); // 预热期混入：中心向量方向应为 (3, 4)
    expect(gate.decide(vec(1, 0, 0, 0), 2, false).score).toBeCloseTo(0.6, 5);
    expect(gate.decide(vec(0, 1, 0, 0), 2, false).score).toBeCloseTo(0.8, 5);
  });

  it('非有限嵌入 → unavailable(non_finite_score)；全零嵌入得 0 分；两者都不改动中心向量', () => {
    const gate = new SpeakerGate({ mode: 'enforce', minEnrollSec: 1.5, trustEnrollSec: 1 });
    gate.decide(new Float32Array([12, 0, 0, 0]), 3, true);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(gate.decide(new Float32Array([bad, 1, 0, 0]), 2, true), `bad=${bad}`).toMatchObject({ decision: 'unavailable', reason: 'non_finite_score', hasScore: false });
    }
    expect(gate.decide(new Float32Array(4), 2, true)).toMatchObject({ decision: 'reject', reason: 'mismatch', score: 0, hasScore: true });
    expect(gate.decide(vec(1, 0, 0, 0), 2, false).score).toBeCloseTo(1, 5);
    expect(gate.enrolledSeconds).toBe(3);
  });

  it('预热期只观察不拒绝，且拒绝区的话也要混入中心向量，门才走得出预热', () => {
    const gate = new SpeakerGate({ mode: 'enforce', acceptThreshold: 0.6, rejectThreshold: 0.4, minEnrollSec: 1.5, minScoreSec: 0.5, maxEnrollSec: 10, trustEnrollSec: 6 });
    expect(gate.decide(vec(1, 0, 0, 0), 2.5, true).decision).toBe('enroll');

    const low = vec(0, 0, 1, 0); // 与中心向量正交：深在拒绝区
    const warm = gate.decide(low, 1, false);
    expect(warm).toMatchObject({ decision: 'pass', reason: 'warmup' });
    expect(isHardReject(warm)).toBe(false);

    const before = gate.enrolledSeconds;
    expect(gate.decide(low, 4, true).reason).toBe('warmup');
    expect(gate.enrolledSeconds).toBeGreaterThan(before);
    expect(gate.enrolledSeconds).toBeGreaterThanOrEqual(6);

    // 可信之后：不像的必须拦
    expect(isHardReject(gate.decide(vec(0, 1, 0, 0), 2, false))).toBe(true);
  });

  it('observe 模式照样判 reject，但永远不是硬拒绝', () => {
    const gate = new SpeakerGate({ mode: 'observe', rejectThreshold: 0.25, minEnrollSec: 1.5, trustEnrollSec: 1 });
    gate.decide(vec(1, 0, 0, 0), 3, true);
    const result = gate.decide(vec(0, 1, 0, 0), 2, true);
    expect(result.decision).toBe('reject');
    expect(isHardReject(result)).toBe(false);
  });

  it('两阈值之间「不确定」：放行、不混入中心向量；match 与 uncertain 都不是硬拒绝', () => {
    const gate = new SpeakerGate({ mode: 'enforce', acceptThreshold: 0.35, rejectThreshold: 0.25, minEnrollSec: 1.5, maxEnrollSec: 10, trustEnrollSec: 1 });
    gate.decide(vec(1, 0, 0, 0), 3, true);
    const before = gate.enrolledSeconds;
    const ambiguous = vec(0.3, Math.sqrt(1 - 0.09), 0, 0); // cos ≈ 0.30
    const result = gate.decide(ambiguous, 2, true);
    expect(result).toMatchObject({ decision: 'pass', reason: 'uncertain' });
    expect(isHardReject(result)).toBe(false);
    expect(gate.enrolledSeconds).toBe(before);
    expect(isHardReject(gate.decide(vec(1, 0, 0, 0), 2, false))).toBe(false);
  });

  it('改参数不丢注册（切 observe、改阈值后中心向量仍在）', () => {
    const gate = new SpeakerGate({ mode: 'enforce', minEnrollSec: 1.5 });
    gate.decide(vec(1, 0, 0, 0), 3, true);
    gate.configure({ mode: 'observe', acceptThreshold: 0.4 });
    expect(gate.enrolled).toBe(true);
    expect(gate.currentMode).toBe('observe');
  });

  it('seed 账号声纹：替换会话注册、立即可信、永不混合；原会话说话人此后被拒', () => {
    const gate = new SpeakerGate({ mode: 'enforce', acceptThreshold: 0.35, rejectThreshold: 0.25, minEnrollSec: 1.5, maxEnrollSec: 10, trustEnrollSec: 6 });
    gate.decide(vec(0, 1, 0, 0), 3, true);
    expect(gate.enrolled).toBe(true);

    gate.seed(vec(1, 0, 0, 0), 8);
    expect(gate.centroidSource).toBe(SPEAKER_SOURCE_USER);
    expect(gate.enrolledSeconds).toBeGreaterThanOrEqual(6);

    const before = gate.enrolledSeconds;
    expect(gate.decide(vec(1, 0, 0, 0), 3, true)).toMatchObject({ decision: 'pass', reason: 'match' });
    expect(gate.enrolledSeconds).toBe(before);
    expect(isHardReject(gate.decide(vec(0, 1, 0, 0), 2, true))).toBe(true);
  });

  it('seed 时长不足信任门限也立即可信（抬到 trustEnrollSec）；reset 清掉来源', () => {
    const gate = new SpeakerGate({ mode: 'enforce', acceptThreshold: 0.6, rejectThreshold: 0.4, trustEnrollSec: 6, maxEnrollSec: 10 });
    gate.seed(vec(1, 0, 0, 0), 2.5);
    expect(gate.enrolledSeconds).toBeGreaterThanOrEqual(6);
    expect(isHardReject(gate.decide(vec(0, 1, 0, 0), 2, false))).toBe(true);
    gate.resetEnrollment();
    expect(gate.enrolled).toBe(false);
    expect(gate.centroidSource).toBe('');
  });

  it('提前打分字节数 = earlyScoreSec × 16kHz × 2 字节', () => {
    expect(new SpeakerGate({ earlyScoreSec: 1.0, minScoreSec: 0.5 }).earlyScoreBytes).toBe(32_000);
  });
});
