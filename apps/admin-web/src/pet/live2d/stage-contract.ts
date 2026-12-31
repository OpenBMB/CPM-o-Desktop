// 桌宠画布与渲染生命周期的边界：不依赖 Pixi、Cubism、音频或会话实现。
import type { RolePackageInfo } from '../roles';
import type { PetStatus } from '../status';

export interface StageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 坐标使用画布内逻辑像素。每个实例只属于一张 canvas；destroy 可在 init 之前调用。 */
export interface PetStageContract {
  init(canvas: HTMLCanvasElement, width: number, height: number): void;
  resize(width: number, height: number): void;
  /** 快速切换时，渲染器负责让旧加载结果失效；destroy 后同样不能提交结果。 */
  loadRole(role: RolePackageInfo): Promise<void>;
  setStatus(status: PetStatus): void;
  setMicLevel(level: number): void;
  setAnimationStrength(value: number): void;
  setReduceMotion(on: boolean): void;
  setLookAt(x: number, y: number): void;
  clearLookAt(): void;
  modelBounds(): StageRect | null;
  hitRect(): StageRect | null;
  /** 只有实际像素轮廓才能返回非 null；不得拿回退包围盒冒充。 */
  maskExtent(): { left: number; right: number } | null;
  hitTest(x: number, y: number): boolean;
  drawMaskDebug(target: HTMLCanvasElement): boolean;
  playTap(): void;
  destroy(): void;
}

export interface PetStageHost {
  /** 现有会话拥有者的真实播放电平（0..1）；没有播放时为 0。不得新建会话或麦克风。 */
  getPlaybackLevel(): number;
}

export type PetStageFactory = (host: PetStageHost) => PetStageContract | Promise<PetStageContract>;
