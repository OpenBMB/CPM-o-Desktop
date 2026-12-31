// Live2D 舞台的 React 宿主（自原桌宠 renderer/pet/live2d/PetCanvas.tsx 移植）：舞台生命周期、角色加载 / 切换、状态同步、
// 视线跟随（壳光标流 onCursor）、拖拽 / 点击（gestures.usePetDrag）、命中函数登记（穿透路由 / 右键在 PetApp 全局处理）。
// 舞台模块（pixi + pixi-live2d-display）动态 import：运行时缺失 / 没有 WebGL 时只提示，不拖垮整页。

import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { usePetDrag, type PetDragTarget, type PetPointerBridge } from '../gestures';
import type { RolePackageInfo } from '../roles';
import type { PetShell } from '../shell';
import type { PetStatus } from '../status';
import { getPlaybackLevel } from '../../store/interactionSession';
import type { PetStageContract } from './stage-contract';
import { petStageRegistry } from './stage-registry';

interface Props {
  shell: PetShell;
  pointer: MutableRefObject<PetPointerBridge>;
  role: RolePackageInfo | null;
  status: PetStatus;
  micLevel: number;
  animationStrength: number;
  reduceMotion: boolean;
  followMouse: boolean;
  /** 跟随范围（px），≥1500 视为全屏。 */
  followRange: number;
  flipped: boolean;
  onFlipChange(flipped: boolean): void;
  hFlipped: boolean;
  onHFlipChange(hFlipped: boolean): void;
  getHShift(): number;
  onHShift(px: number, commit: boolean): void;
  /** 开发：可视化命中区域（?hit=1）。 */
  showHitArea: boolean;
  onTap(): void;
  /** 唤醒计数（喊名字开始对话，契约 §11）：每加一播一次点按动作当唤醒动作（0 = 还没唤醒过）。 */
  wakeSignal: number;
  /** 角色加载结果（'' = 成功，清掉此前的错误提示）。 */
  onLoadError(message: string): void;
}

/** Live2D 动作会横向摆动：贴边时离窗口缘留的余量。 */
const LIVE2D_EDGE_MARGIN_PX = 12;

export function PetCanvas({
  shell,
  pointer,
  role,
  status,
  micLevel,
  animationStrength,
  reduceMotion,
  followMouse,
  followRange,
  flipped,
  onFlipChange,
  hFlipped,
  onHFlipChange,
  getHShift,
  onHShift,
  showHitArea,
  onTap,
  wakeSignal,
  onLoadError,
}: Props): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<PetStageContract | null>(null);
  const [stageReady, setStageReady] = useState(0);
  const hitDebugRef = useRef<HTMLDivElement | null>(null);
  const boundsDebugRef = useRef<HTMLDivElement | null>(null);
  const maskDebugRef = useRef<HTMLCanvasElement | null>(null);
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;

  // 唤醒动作：复用角色包的点按动作组（不另做美术）
  useEffect(() => {
    if (wakeSignal > 0) stageRef.current?.playTap();
  }, [wakeSignal]);

  // 拖拽 / 命中用的角色几何（画布内坐标）
  const targetRef = useRef<PetDragTarget | null>(null);
  targetRef.current = {
    hitTest: (x, y) => stageRef.current?.hitTest(x, y) === true,
    charExtent: (requireMask) => {
      const stage = stageRef.current;
      if (!stage) return null;
      const mask = stage.maskExtent();
      if (mask !== null || requireMask) return mask;
      const bounds = stage.modelBounds();
      return bounds !== null ? { left: bounds.x, right: bounds.x + bounds.width } : null;
    },
    tapFeedback: () => stageRef.current?.playTap(),
    edgeMargin: LIVE2D_EDGE_MARGIN_PX,
  };

  // 命中函数登记给穿透路由 / 右键（窗口 client 坐标）
  useEffect(() => {
    const bridge = pointer.current;
    const hit = (clientX: number, clientY: number): boolean => {
      const rect = canvasRef.current?.getBoundingClientRect();
      return !!rect && stageRef.current?.hitTest(clientX - rect.left, clientY - rect.top) === true;
    };
    bridge.hitPet = hit;
    return () => {
      if (bridge.hitPet === hit) bridge.hitPet = null;
    };
  }, [pointer]);

  // 舞台生命周期（动态加载 pixi / Live2D）
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return undefined;
    let disposed = false;
    let stage: PetStageContract | null = null;
    let observer: ResizeObserver | null = null;
    void petStageRegistry.create(role, { getPlaybackLevel })
      .then((next) => {
        if (disposed) { next.destroy(); return; }
        try {
          next.init(canvas, wrap.clientWidth, wrap.clientHeight);
        } catch (error) {
          next.destroy();
          onLoadErrorRef.current(`无法创建 Live2D 画布（WebGL 不可用？）：${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        stage = next;
        stageRef.current = next;
        observer = new ResizeObserver(() => next.resize(wrap.clientWidth, wrap.clientHeight));
        observer.observe(wrap);
        setStageReady((count) => count + 1);
      })
      .catch((error: unknown) => {
        if (!disposed) onLoadErrorRef.current(`Live2D 运行时加载失败：${error instanceof Error ? error.message : String(error)}`);
      });
    // 诊断：页面被判不可见会停 rAF、动画定格；WebGL 上下文丢失
    const onVisibility = (): void => {
      console.warn(`[pet-diag] visibility=${document.visibilityState}`);
    };
    const onContextLost = (event: Event): void => {
      event.preventDefault();
      console.error('[pet-diag] webgl context lost');
    };
    document.addEventListener('visibilitychange', onVisibility);
    canvas.addEventListener('webglcontextlost', onContextLost);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      observer?.disconnect();
      stage?.destroy();
      if (stageRef.current === stage) stageRef.current = null;
    };
  }, []);

  // 角色包加载 / 切换（先加载新模型，成功再替换；失败保留当前角色并提示）
  useEffect(() => {
    const stage = stageRef.current;
    if (!role || !stage) return undefined;
    pointer.current.resetPassthrough();
    let cancelled = false;
    stage
      .loadRole(role)
      .then(() => {
        if (!cancelled) onLoadErrorRef.current('');
      })
      .catch((error: unknown) => {
        console.error(`[live2d] 角色 ${role.id} 加载失败`, error);
        if (!cancelled) onLoadErrorRef.current(`角色包「${role.name}」加载失败：${error instanceof Error ? error.message : String(error)}`);
      });
    return () => {
      cancelled = true;
    };
    // 只按角色 id 与舞台就绪重载（role 对象每次渲染可能是新引用）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role?.id, stageReady]);

  useEffect(() => stageRef.current?.setStatus(status), [status, stageReady]);
  useEffect(() => stageRef.current?.setMicLevel(micLevel), [micLevel, stageReady]);
  useEffect(() => stageRef.current?.setAnimationStrength(animationStrength / 100), [animationStrength, stageReady]);
  useEffect(() => stageRef.current?.setReduceMotion(reduceMotion), [reduceMotion, stageReady]);

  // 全局视线跟随：壳推屏幕光标 + 窗口左上，换算成相对「头部」的归一化向量（光标在屏幕任何位置都能跟着看）
  useEffect(() => {
    if (!followMouse) {
      stageRef.current?.clearLookAt();
      return undefined;
    }
    return shell.onCursor((sx, sy, wx, wy) => {
      const stage = stageRef.current;
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!stage || !rect) return;
      // 头部参考点：画布水平中点、垂直 30% 处（Live2D 半身模型的头部大致位置）
      const headX = wx + rect.left + rect.width / 2;
      const headY = wy + rect.top + rect.height * 0.3;
      // 跟随范围衰减：超出 range 后在 30% 缓冲带内线性回正，避免远处一直歪脖子
      let fade = 1;
      if (followRange < 1500) {
        const dist = Math.hypot(sx - headX, sy - headY);
        fade = Math.max(0, Math.min(1, (followRange * 1.3 - dist) / (followRange * 0.3)));
      }
      // 400 / 300px 内线性映射到 [-1,1]，更远视角保持极限角度
      stage.setLookAt(((sx - headX) / 400) * fade, ((sy - headY) / 300) * fade);
    });
  }, [shell, followMouse, followRange, stageReady]);

  usePetDrag({ shell, pointer, canvasRef, wrapRef, targetRef, flipped, onFlipChange, hFlipped, onHFlipChange, getHShift, onHShift, onTap });

  // 开发：命中区域可视化（红色半透明像素 = alpha mask 实际拦截鼠标的轮廓；蓝框 = 模型包围盒；mask 未就绪时红框 = 回退矩形）
  useEffect(() => {
    if (!showHitArea) return undefined;
    let frame = 0;
    const apply = (element: HTMLDivElement | null, rect: { x: number; y: number; width: number; height: number } | null): void => {
      if (!element) return;
      if (!rect) {
        element.style.display = 'none';
        return;
      }
      element.style.display = 'block';
      element.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
      element.style.width = `${rect.width}px`;
      element.style.height = `${rect.height}px`;
    };
    const tick = (): void => {
      const stage = stageRef.current;
      const maskCanvas = maskDebugRef.current;
      const maskOk = !!maskCanvas && !!stage && stage.drawMaskDebug(maskCanvas);
      if (maskCanvas) maskCanvas.style.display = maskOk ? 'block' : 'none';
      const hit = maskOk ? null : (stage?.hitRect() ?? null);
      apply(hitDebugRef.current, hit);
      apply(boundsDebugRef.current, stage?.modelBounds() ?? null);
      if (hitDebugRef.current && hit) hitDebugRef.current.dataset['size'] = `命中 ${Math.round(hit.width)}×${Math.round(hit.height)}`;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [showHitArea]);

  return (
    <div className="pet-canvas-wrap" ref={wrapRef}>
      <canvas ref={canvasRef} />
      {showHitArea && (
        <>
          <div className="hit-debug hit-debug-bounds" ref={boundsDebugRef} />
          <div className="hit-debug hit-debug-hit" ref={hitDebugRef} />
          <canvas className="hit-debug hit-debug-mask" ref={maskDebugRef} />
        </>
      )}
    </div>
  );
}
