// Live2D 舞台：pixi 应用 + 模型加载 + 状态动画（自原桌宠 renderer/pet/live2d/stage.ts 移植；契约 docs/desktop-pet.md §7）。
//
// 动画原则：待机呼吸 / 眨眼由 Cubism 自带机制驱动；状态差异通过低频参数偏置表达（聆听前倾、思考视线上飘、
// 说话口型随播放电平），不做高频跳动。
//
// 同时支持 Cubism 4（model3.json，需 live2dcubismcore.min.js）与 Cubism 2（model.json，需 live2d.min.js）两代模型；
// 参数 API 与命名差异由 ParamAdapter 统一。两份运行时由 pet.html 先于业务包加载——pixi-live2d-display 载入时就检查，
// 所以本模块由 PetCanvas 动态 import（运行时缺失时只报角色加载失败，不拖垮整页；orb 角色根本不加载 pixi）。
//
// 命中：低频（500ms）把模型渲进 128px 宽的离屏 RenderTexture，读回 alpha 通道当 mask，hitTest 变成 O(1) 查表，
// 「抠像级」轮廓命中；mousemove / 光标流路径上没有任何 GPU 交互。
//
// 空闲 CPU：ticker 限帧（待机 24fps / 有状态动画 30fps，见 MAX_FPS_*）+ mask 低频刷新——
// Windows 上满帧 60fps + 150ms 一次 readback（GPU→CPU 回读会强制同步）曾实测吃掉单核 30%+。

import * as PIXI from 'pixi.js';
import { Live2DModel, MotionPriority } from 'pixi-live2d-display';
import { getPlaybackLevel } from '../../store/interactionSession';
import { alphaMaskFrom, maskDecision, type AlphaMask, type MaskSource } from './mask';
import type { RolePackageInfo } from '../roles';
import type { PetStatus } from '../status';
import type { PetStageContract, StageRect } from './stage-contract';
export type { StageRect } from './stage-contract';

PIXI.utils.skipHello();
Live2DModel.registerTicker(PIXI.Ticker);

/**
 * 电平换算：store 的 micLevel 与 getPlaybackLevel() 都是 analyserLevel 口径（时域 RMS×3 封顶 1），
 * 原桌宠是裸 RMS（播放另乘音量 0.8）——系数按此换算，动画幅度与原桌宠一致。
 */
const MIC_ATTENTION_GAIN = 8 / 3;
const MOUTH_GAIN = (7 * 0.8) / 3;

interface Cubism4CoreLike {
  setParameterValueById(id: string, value: number, weight?: number): void;
  addParameterValueById(id: string, value: number, weight?: number): void;
}

interface Cubism2CoreLike {
  setParamFloat(id: string, value: number, weight?: number): void;
  addToParamFloat(id: string, value: number, weight?: number): void;
}

interface FocusControllerLike {
  focus(x: number, y: number, instant?: boolean): void;
}

/** Cubism 4 参数名 → Cubism 2 参数名。 */
const C2_PARAM_MAP: Record<string, string> = {
  ParamAngleX: 'PARAM_ANGLE_X',
  ParamAngleY: 'PARAM_ANGLE_Y',
  ParamAngleZ: 'PARAM_ANGLE_Z',
  ParamBodyAngleX: 'PARAM_BODY_ANGLE_X',
  ParamBodyAngleZ: 'PARAM_BODY_ANGLE_Z',
  ParamEyeBallX: 'PARAM_EYE_BALL_X',
  ParamEyeBallY: 'PARAM_EYE_BALL_Y',
  ParamMouthOpenY: 'PARAM_MOUTH_OPEN_Y',
  ParamBrowLY: 'PARAM_BROW_L_Y',
  ParamBrowRY: 'PARAM_BROW_R_Y',
};

/** 屏蔽两代 coreModel API 差异；参数缺失时静默忽略（Cubism 4 模型直接用 manifest 给的名字，含旧式 PARAM_* 命名）。 */
class ParamAdapter {
  private c4: Cubism4CoreLike | null = null;

  private c2: Cubism2CoreLike | null = null;

  constructor(coreModel: unknown) {
    const core = coreModel as Record<string, unknown>;
    if (typeof core.setParameterValueById === 'function') this.c4 = coreModel as Cubism4CoreLike;
    else if (typeof core.setParamFloat === 'function') this.c2 = coreModel as Cubism2CoreLike;
  }

  set(id: string, value: number): void {
    try {
      if (this.c4) this.c4.setParameterValueById(id, value, 1);
      else this.c2?.setParamFloat(C2_PARAM_MAP[id] ?? id, value);
    } catch {
      /* 模型缺该参数 */
    }
  }

  add(id: string, value: number): void {
    try {
      if (this.c4) this.c4.addParameterValueById(id, value, 1);
      else this.c2?.addToParamFloat(C2_PARAM_MAP[id] ?? id, value);
    } catch {
      /* 模型缺该参数 */
    }
  }
}

export class PetStage implements PetStageContract {
  /** alpha mask 目标宽度（px）：128 足够勾出轮廓，读回开销可忽略。 */
  private static readonly MASK_TARGET_W = 128;

  /** mask 刷新间隔（秒）：只服务 hover 命中，低频足够（呼吸 / 眨眼是慢动作，0.5s 的轮廓滞后无感）。 */
  private static readonly MASK_INTERVAL_S = 0.5;

  /** 主画布读回通道的刷新间隔（秒）：整屏 readPixels 比离屏贵（GPU→CPU 强制同步），放慢一档（命中仍跟得上鼠标）。 */
  private static readonly MASK_SCREEN_INTERVAL_S = 1.0;

  /** 有状态动画（聆听 / 说话 / 思考…）时的渲染上限：30fps 对口型 / 前倾足够平滑。 */
  private static readonly MAX_FPS_ACTIVE = 30;

  /** 纯待机（idle，只剩呼吸 / 眨眼）时的渲染上限：再降一档。 */
  private static readonly MAX_FPS_IDLE = 24;

  /** alpha 阈值：高于该值的像素视为「宠物本体」。 */
  private static readonly MASK_ALPHA_THRESHOLD = 24;

  private app: PIXI.Application | null = null;

  private model: Live2DModel | null = null;

  /** 离屏 alpha mask（仅 alpha 通道，maskW*maskH，行优先、自上而下）。 */
  private maskData: Uint8Array | null = null;

  /** 上一帧 mask（时间并集用：轮廓取新旧两帧并集，防动作快时截断）。 */
  private maskPrev: Uint8Array | null = null;

  private maskW = 0;

  private maskH = 0;

  /** mask 像素 / 画布 CSS 像素 的缩放比。 */
  private maskScale = 0;

  private maskTexture: PIXI.RenderTexture | null = null;

  /** 离屏 mask 纹理当前的尺寸（与 maskW/H 分开记：回退到主画布读回时纹理可能不再重建）。 */
  private maskTextureW = 0;

  private maskTextureH = 0;

  /**
   * alpha mask 的取样通道：offscreen = 模型单独渲进 RenderTexture（默认，开销小）；
   * screen = 读回主画布上一帧（给那些在离屏渲不出像素的模型兜底，换角色时重置回 offscreen）。
   */
  private maskSource: MaskSource = 'offscreen';

  /** mask 取样异常只报一次（每帧报会刷屏）。 */
  private maskErrorLogged = false;

  /** 上次 mask 刷新时刻（this.time），-Infinity = 立即刷新。 */
  private maskLastAt = -Infinity;

  private role: RolePackageInfo | null = null;

  private status: PetStatus = 'idle';

  private strength = 0.7;

  private reduceMotion = false;

  private micLevel = 0;

  private mouthOpen = 0;

  private time = 0;

  /** 全局鼠标焦点（归一化 -1..1），null = 回正。 */
  private focusTarget: { x: number; y: number } | null = null;

  /** 当前模型的参数适配器（换模型时重建）。 */
  private params: ParamAdapter | null = null;

  /** 加载序号：连续切换时只认最后一次（慢的旧加载回来不许顶掉新模型）。 */
  private loadSeq = 0;

  /** 建 pixi 应用（没有 WebGL 时抛错，由调用方提示）。 */
  init(canvas: HTMLCanvasElement, width: number, height: number): void {
    this.app = new PIXI.Application({
      view: canvas,
      width: Math.max(1, width),
      height: Math.max(1, height),
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: window.devicePixelRatio || 1,
    });
    // 空闲 CPU：渲染上限 30fps（原 60fps 满帧在 WebView2 上空转吃单核 30%+；待机呼吸 / 眨眼 30fps 足够平滑，
    // idle 状态在 setStatus 里再降到 24fps）
    this.app.ticker.maxFPS = PetStage.MAX_FPS_ACTIVE;
    this.app.ticker.add(() => {
      if (!this.app) return;
      this.time += this.app.ticker.deltaMS / 1000;
      this.updateMask();
    });
  }

  resize(width: number, height: number): void {
    if (!this.app || width < 1 || height < 1) return;
    this.app.renderer.resize(width, height);
    this.layout();
    this.maskLastAt = -Infinity; // 画布尺寸变了，下一帧立即重建 mask
  }

  setStatus(status: PetStatus): void {
    this.status = status;
    // 空闲降耗：纯待机（idle）再降一档帧率；其余状态回到 30fps（说话口型 / 聆听点头在 30fps 依旧平滑）
    const fps = status === 'idle' ? PetStage.MAX_FPS_IDLE : PetStage.MAX_FPS_ACTIVE;
    if (this.app && this.app.ticker.maxFPS !== fps) this.app.ticker.maxFPS = fps;
  }

  setMicLevel(level: number): void {
    this.micLevel = level;
  }

  setAnimationStrength(value: number): void {
    this.strength = Math.min(1, Math.max(0, value));
  }

  setReduceMotion(on: boolean): void {
    this.reduceMotion = on;
    this.applyFocus();
  }

  /** 视线跟随：x 右为正、y 下为正，范围 [-1,1]。focusController 自带缓动，转头柔和。 */
  setLookAt(x: number, y: number): void {
    this.focusTarget = { x: Math.max(-1, Math.min(1, x)), y: Math.max(-1, Math.min(1, y)) };
    this.applyFocus();
  }

  clearLookAt(): void {
    this.focusTarget = null;
    this.applyFocus();
  }

  private applyFocus(): void {
    const controller = (this.model?.internalModel as unknown as { focusController?: FocusControllerLike } | undefined)?.focusController;
    if (!controller) return;
    const damp = this.reduceMotion ? 0.4 : 1;
    const target = this.focusTarget;
    // Cubism 坐标 y 向上为正，屏幕 y 向下为正，取反
    controller.focus((target?.x ?? 0) * damp, -(target?.y ?? 0) * damp, false);
  }

  /** 先加载新模型，成功后再替换旧模型——加载失败保留当前角色（抛错由调用方提示）。 */
  async loadRole(role: RolePackageInfo): Promise<void> {
    if (!this.app) throw new Error('舞台未初始化');
    if (!role.live2d?.model) throw new Error('该角色包不是 Live2D 渲染器');
    const url = `${role.baseUrl}/${role.live2d.model}`;
    const seq = ++this.loadSeq;
    const model = await Live2DModel.from(url, { autoInteract: false });
    if (!this.app || seq !== this.loadSeq) {
      model.destroy();
      return;
    }
    if (this.model) {
      this.app.stage.removeChild(this.model);
      this.model.destroy();
    }
    this.maskData = null;
    this.maskPrev = null;
    this.maskSource = 'offscreen'; // 新模型先按默认通道试，别把上一个角色的回退口径带过来
    this.model = model;
    this.role = role;
    this.params = null; // 新模型重建参数适配器
    this.app.stage.addChild(model);
    this.layout();
    this.maskLastAt = -Infinity; // 新模型下一帧立即重建 mask
    model.internalModel.on('beforeModelUpdate', () => this.applyOverrides());
    this.applyFocus();
  }

  private layout(): void {
    if (!this.app || !this.model || !this.role) return;
    const model = this.model;
    const w = this.app.screen.width;
    const h = this.app.screen.height;
    const rawW = model.internalModel.width;
    const rawH = model.internalModel.height;
    if (!(rawW > 0) || !(rawH > 0)) return;
    const fit = Math.min(w / rawW, h / rawH) * (this.role.live2d?.scale ?? 1);
    model.scale.set(fit);
    model.anchor.set(0.5, 1);
    model.position.set(w / 2, h);
  }

  /** 模型整体包围盒（相对画布 CSS 坐标）；调试可视化用。 */
  modelBounds(): StageRect | null {
    if (!this.model) return null;
    const bounds = this.model.getBounds();
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }

  /** 命中矩形（相对画布 CSS 坐标）：模型包围盒向内收窄；仅作为 alpha mask 未就绪 / 提取失败时的回退判定。 */
  hitRect(): StageRect | null {
    const bounds = this.modelBounds();
    if (!bounds) return null;
    const padX = bounds.width * 0.18;
    const padTop = bounds.height * 0.06;
    return { x: bounds.x + padX, y: bounds.y + padTop, width: bounds.width - padX * 2, height: bounds.height - padTop };
  }

  /**
   * 低频刷新 alpha mask（两条取样通道，见 maskSource）：
   * - offscreen（默认）：把模型按画布布局缩放渲进低分辨率 RenderTexture，读回 alpha；开销小，不碰主画布。
   * - screen（回退）：读回主画布上一帧的像素再降采样——有的模型（如 Wanko 小狗）在离屏 RenderTexture 上
   *   渲不出任何像素（2026-12-21 实测：主画布正常、离屏全透明，与 RT 尺寸 / transform 无关），
   *   离屏取不到就自动改走这条，桌宠照样是抠像级命中、不会整只变成点不到。
   * 两条都取不到（真没画出来 / 上下文丢失）时 maskData 置 null，由 hitTest 回退包围盒矩形——
   * 「看得见就点得到」是硬底线：没有命中就意味着窗口恒穿透，用户连右键切角色都做不到。
   */
  private updateMask(): void {
    const app = this.app;
    const model = this.model;
    if (!app || !model) return;
    const interval = this.maskSource === 'screen' ? PetStage.MASK_SCREEN_INTERVAL_S : PetStage.MASK_INTERVAL_S;
    if (this.time - this.maskLastAt < interval) return;
    const w = app.screen.width;
    const h = app.screen.height;
    if (w < 1 || h < 1) return;
    this.maskLastAt = this.time;
    const scale = Math.min(1, PetStage.MASK_TARGET_W / w);
    const mw = Math.max(1, Math.round(w * scale));
    const mh = Math.max(1, Math.round(h * scale));
    try {
      const renderer = app.renderer as PIXI.Renderer;
      let sampled = this.maskSource === 'screen' ? this.sampleFromScreen(renderer, mw, mh) : this.sampleOffscreen(renderer, model, mw, mh, scale);
      if (maskDecision(this.maskSource, sampled) === 'fallback') {
        // 这个模型在离屏 RenderTexture 上渲不出东西（Wanko 实测如此）：改走主画布读回，这一轮就换
        this.maskSource = 'screen';
        console.warn(`[pet] 角色「${this.role?.id ?? '?'}」的离屏 alpha mask 为空，改用主画布读回做命中判定`);
        sampled = this.sampleFromScreen(renderer, mw, mh);
      }
      if (maskDecision(this.maskSource, sampled) === 'rect' || sampled === null) {
        // 两条通道都取不到：回退包围盒矩形判定（宁可命中区大一点，也不能让桌宠点不到）
        this.maskData = null;
        this.maskPrev = null;
        return;
      }
      const n = mw * mh;
      if (!this.maskData || this.maskData.length !== n) {
        this.maskData = new Uint8Array(n);
        this.maskPrev = null; // 尺寸变化，旧帧作废
      } else {
        // 留存上一帧（复用缓冲区），供轮廓做时间并集
        if (!this.maskPrev || this.maskPrev.length !== n) this.maskPrev = new Uint8Array(n);
        this.maskPrev.set(this.maskData);
      }
      this.maskData.set(sampled.data);
      this.maskW = mw;
      this.maskH = mh;
      this.maskScale = scale;
    } catch (error) {
      this.maskData = null; // 提取失败（如 WebGL 上下文丢失）回退矩形判定
      this.maskPrev = null;
      // 静默失败会让命中悄悄退化成矩形（桌宠「点不准」却查不出原因）：留一行诊断
      if (!this.maskErrorLogged) {
        this.maskErrorLogged = true;
        console.error('[pet] alpha mask 取样失败，命中判定回退到包围盒矩形', error);
      }
    }
  }

  /** 离屏取样：模型单独渲进低分辨率 RenderTexture 再读回 alpha。 */
  private sampleOffscreen(renderer: PIXI.Renderer, model: Live2DModel, mw: number, mh: number, scale: number): AlphaMask | null {
    if (!this.maskTexture || this.maskTextureW !== mw || this.maskTextureH !== mh) {
      this.maskTexture?.destroy(true);
      this.maskTexture = PIXI.RenderTexture.create({ width: mw, height: mh, resolution: 1 });
      this.maskTextureW = mw;
      this.maskTextureH = mh;
    }
    renderer.render(model, {
      renderTexture: this.maskTexture,
      clear: true,
      // 根变换 = 整体缩小到 mask 分辨率，模型自身的舞台布局（位置 / 缩放）保留
      transform: new PIXI.Matrix(scale, 0, 0, scale, 0, 0),
    });
    const extract = renderer.plugins['extract'] as PIXI.Extract;
    const rgba = extract.pixels(this.maskTexture);
    return alphaMaskFrom(rgba, mw, mh, mw, mh, PetStage.MASK_ALPHA_THRESHOLD);
  }

  /** 当前命中判定走哪条路：alpha mask 的两条取样通道之一，或 mask 不可用时的包围盒矩形（诊断 / 验收用）。 */
  hitSource(): 'offscreen' | 'screen' | 'rect' {
    return this.maskData === null ? 'rect' : this.maskSource;
  }

  /** 命中判定的诊断快照（`?hit=1` 调试与验收脚本用；不参与渲染）。 */
  maskDiagnostics(): { source: string; hasModel: boolean; maskW: number; maskH: number; maskScale: number; time: number; lastAt: number } {
    return {
      source: this.hitSource(),
      hasModel: this.model !== null,
      maskW: this.maskW,
      maskH: this.maskH,
      maskScale: this.maskScale,
      time: Math.round(this.time * 100) / 100,
      lastAt: Number.isFinite(this.maskLastAt) ? Math.round(this.maskLastAt * 100) / 100 : -1,
    };
  }

  /** 主画布读回取样：读上一帧的画布像素（物理分辨率）再降采样到 mask 分辨率（命中滞后一帧，肉眼无感）。 */
  private sampleFromScreen(renderer: PIXI.Renderer, mw: number, mh: number): AlphaMask | null {
    const extract = renderer.plugins['extract'] as PIXI.Extract;
    const rgba = extract.pixels();
    const srcW = Math.max(1, Math.round(renderer.width));
    const srcH = Math.max(1, Math.round(renderer.height));
    if (rgba.length < srcW * srcH * 4) return null;
    return alphaMaskFrom(rgba, srcW, srcH, mw, mh, PetStage.MASK_ALPHA_THRESHOLD);
  }

  /**
   * 角色可见轮廓的左右缘（相对画布 CSS 坐标）：当前帧与上一帧 mask 的并集，再外扩 2 格（约 5 CSS px 余量）。
   * 贴边平移量上限与看门狗用；null = mask 未就绪。
   */
  maskExtent(): { left: number; right: number } | null {
    const mask = this.maskData;
    if (!mask || this.maskScale <= 0 || this.maskW < 1 || this.maskH < 1) return null;
    const w = this.maskW;
    const h = this.maskH;
    const threshold = PetStage.MASK_ALPHA_THRESHOLD;
    const prev = this.maskPrev && this.maskPrev.length === mask.length ? this.maskPrev : null;
    let minX = Infinity;
    let maxX = -Infinity;
    for (let y = 0; y < h; y += 1) {
      const row = y * w;
      for (let x = 0; x < w; x += 1) {
        const i = row + x;
        if ((mask[i] ?? 0) <= threshold && (!prev || (prev[i] ?? 0) <= threshold)) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    if (!(maxX >= minX)) return null;
    const inv = 1 / this.maskScale; // mask 格 → CSS px
    return { left: Math.floor(Math.max(0, minX - 2) * inv), right: Math.ceil(Math.min(w, maxX + 3) * inv) };
  }

  /**
   * 命中检测（相对画布 CSS 坐标）：优先查 alpha mask 做像素级判定；采样 3×3 邻域相当于向外膨胀约 1 个 mask 像素
   * （约 2~3 CSS px），缓解发丝等细窄边缘的命中抖动。mask 不可用时回退到收窄矩形。
   */
  hitTest(x: number, y: number): boolean {
    const mask = this.maskData;
    if (mask && this.maskScale > 0) {
      const cx = Math.round(x * this.maskScale);
      const cy = Math.round(y * this.maskScale);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const px = cx + dx;
          const py = cy + dy;
          if (px < 0 || py < 0 || px >= this.maskW || py >= this.maskH) continue;
          if ((mask[py * this.maskW + px] ?? 0) > PetStage.MASK_ALPHA_THRESHOLD) return true;
        }
      }
      return false;
    }
    const rect = this.hitRect();
    return !!rect && x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
  }

  /** 调试可视化：把当前 alpha mask 画到目标 canvas（命中区域 = 半透明红）；false = mask 尚未就绪。 */
  drawMaskDebug(target: HTMLCanvasElement): boolean {
    const mask = this.maskData;
    if (!mask || this.maskW < 1 || this.maskH < 1) return false;
    if (target.width !== this.maskW || target.height !== this.maskH) {
      target.width = this.maskW;
      target.height = this.maskH;
    }
    const ctx = target.getContext('2d');
    if (!ctx) return false;
    const image = ctx.createImageData(this.maskW, this.maskH);
    for (let i = 0; i < mask.length; i += 1) {
      image.data[i * 4] = 255;
      image.data[i * 4 + 1] = 69;
      image.data[i * 4 + 2] = 58;
      image.data[i * 4 + 3] = (mask[i] ?? 0) > PetStage.MASK_ALPHA_THRESHOLD ? 80 : 0;
    }
    ctx.putImageData(image, 0, 0);
    return true;
  }

  /** 点按动作（manifest 的 tap 动作组；空串 = 该模型没有点按动作）。 */
  playTap(): void {
    const group = this.role?.live2d?.motions?.tap ?? 'TapBody';
    if (group === '') return;
    void this.model?.motion(group, undefined, MotionPriority.NORMAL);
  }

  /** 每帧参数偏置：在 motion / physics 之后、模型提交之前叠加。 */
  private applyOverrides(): void {
    const coreModel = this.model?.internalModel.coreModel;
    if (!coreModel) return;
    if (!this.params) this.params = new ParamAdapter(coreModel);
    const p = this.params;
    const k = this.reduceMotion ? 0.35 : 1;
    const s = this.strength * k;
    const t = this.time;
    const lipParam = this.role?.live2d?.lipSyncParam ?? 'ParamMouthOpenY';

    switch (this.status) {
      case 'listening': {
        // 注意力集中：轻微前倾 + 随麦克风电平的细微点头
        const attention = Math.min(1, this.micLevel * MIC_ATTENTION_GAIN);
        p.add('ParamBodyAngleZ', 2 * s);
        p.add('ParamAngleY', (-3 - attention * 4) * s);
        this.decayMouth(p, lipParam);
        break;
      }
      case 'thinking': {
        // 低频循环：视线上飘 + 缓慢摆头，不用机械旋转
        p.add('ParamEyeBallY', 0.6 * s);
        p.add('ParamEyeBallX', Math.sin(t * 0.8) * 0.4 * s);
        p.add('ParamAngleZ', Math.sin(t * 0.9) * 4 * s);
        this.decayMouth(p, lipParam);
        break;
      }
      case 'speaking': {
        // 口型随播放电平（直接读播放器，不走 React）；平滑避免抖动
        const target = Math.min(1, getPlaybackLevel() * MOUTH_GAIN);
        this.mouthOpen += (target - this.mouthOpen) * 0.35;
        p.set(lipParam, this.mouthOpen);
        p.add('ParamAngleY', Math.sin(t * 2.1) * 2 * s);
        break;
      }
      case 'tool': {
        // 明确「工作中」：身体小幅侧摆
        p.add('ParamBodyAngleX', Math.sin(t * 1.6) * 3 * s);
        p.add('ParamAngleZ', Math.sin(t * 1.6 + 1) * 3 * s);
        this.decayMouth(p, lipParam);
        break;
      }
      case 'connecting': {
        p.add('ParamAngleY', -2 * s);
        this.decayMouth(p, lipParam);
        break;
      }
      case 'error': {
        p.add('ParamAngleZ', Math.sin(t * 14) * 1.5 * s);
        p.add('ParamBrowLY', -0.6 * s);
        p.add('ParamBrowRY', -0.6 * s);
        this.decayMouth(p, lipParam);
        break;
      }
      default:
        this.decayMouth(p, lipParam);
        break;
    }
  }

  private decayMouth(p: ParamAdapter, lipParam: string): void {
    if (this.mouthOpen > 0.01) {
      this.mouthOpen *= 0.8;
      p.set(lipParam, this.mouthOpen);
    } else {
      this.mouthOpen = 0;
    }
  }

  destroy(): void {
    this.maskTexture?.destroy(true);
    this.maskTexture = null;
    this.maskData = null;
    this.maskPrev = null;
    this.model?.destroy();
    this.model = null;
    this.app?.destroy(false);
    this.app = null;
  }
}
