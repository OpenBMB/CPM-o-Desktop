/**
 * 前台 take_photo 的高清抓拍（持有窗口执行，见 store/interactionSession 的 client.photo.request）。
 * 从原管理界面 apps/admin-web/src/utils/photoCapture.ts 照搬（coding-web 不 import 原管理界面的代码）。
 *
 * 实时视频帧长边 ≤1280、JPEG 0.7（utils/videoCompositor），单路摄像头优先采集 720p。
 * 拍照要的是「这台摄像头能给的最清楚的一张」，所以：
 * 1. 临时把**同一条**摄像头轨道调高到它支持的最高分辨率（applyConstraints 的 ideal 取 4K，浏览器自己挑最接近的档位；
 *    MacBook 自带摄像头通常是 1920×1080）——不另开一路 getUserMedia，免得系统再弹一次授权、或同一设备开两路互相抢；
 * 2. 等预览 <video> 的尺寸换到新档位、再等一帧新画面（换档后头一两帧可能还是旧尺寸 / 过渡画面）；
 * 3. 原尺寸画到画布，JPEG 0.92 编码（超上限才逐级降质量）；
 * 4. 无论成败都把轨道调回原来的尺寸（按换档前的实际宽高给 ideal），模型那一路的抓帧随即恢复原样。
 *
 * 像素不做镜像：预览里的镜像只是 CSS（VideoPreview 的 scaleX(-1)），照片保持真实朝向（文字可读，与手机后摄 / 系统相机一致）。
 */

/**
 * 照片 JPEG 字节上限：协议 INTERACTION_PHOTO_MAX_BYTES 的镜像（两边相等由 test/photo-capture.test.ts 钉住）。
 */
export const PHOTO_UPLOAD_MAX_BYTES = 12 * 1024 * 1024;

/** 拍照 JPEG 质量：肉眼看不出压缩痕迹，体积比 PNG 小一个数量级。 */
export const PHOTO_JPEG_QUALITY = 0.92;
/** 超上限时逐级降质量的台阶。 */
export const PHOTO_FALLBACK_QUALITIES = [0.85, 0.75, 0.6] as const;
/** 换档目标：ideal 取 4K，浏览器按 fitness distance 落到摄像头支持的最近档位（不支持的不会报错）。 */
export const PHOTO_IDEAL_SIZE = { width: 3840, height: 2160 } as const;
/** 等预览尺寸换档的上限：到点还没换就按当时的画面拍（宁可清晰度低一点，也不让人干等）。 */
export const PHOTO_RESIZE_WAIT_MS = 1_500;
/** 等一帧新画面的上限（requestVideoFrameCallback 不可用 / 不回调时）。 */
export const PHOTO_FRAME_WAIT_MS = 200;
/** applyConstraints 的上限：个别摄像头 / WebKit 版本换档时这个 promise 迟迟不落定，到点按当前画面拍（复原同样限时）。 */
export const PHOTO_CONSTRAINT_TIMEOUT_MS = 2_000;

export type PhotoCaptureFailure = 'paused' | 'not_ready' | 'encode_failed' | 'too_large';

export class PhotoCaptureError extends Error {
  constructor(
    readonly code: PhotoCaptureFailure,
    message: string,
  ) {
    super(message);
    this.name = 'PhotoCaptureError';
  }
}

export interface CapturedPhoto {
  /** base64 JPEG（不含 data: 前缀）。 */
  data: string;
  width: number;
  height: number;
  /** JPEG 字节数。 */
  bytes: number;
}

export interface CapturePhotoOptions {
  /** JPEG 字节上限（协议 INTERACTION_PHOTO_MAX_BYTES）。 */
  maxBytes: number;
  /** 是否尝试临时调高分辨率（测试 / 不支持 applyConstraints 的环境可关）。默认开。 */
  upscale?: boolean;
  /** 画面定格（画到画布）那一刻回调：快门闪光放在这里，不等编码 / 复原分辨率。 */
  onShutter?: () => void;
}

/** promise 限时：到点 resolve 'timeout'（原 promise 不取消，晚到的结果 / 错误丢弃）。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => resolve('timeout'), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

type ConstraintCapableTrack = Pick<MediaStreamTrack, 'enabled' | 'readyState' | 'getSettings' | 'getConstraints'> & {
  applyConstraints?: MediaStreamTrack['applyConstraints'];
};

type FrameCallbackVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/** 摄像头这一路能不能拍：轨道活着、没被暂停（暂停时 track.enabled=false，画出来是黑的）。 */
export function photoTrackProblem(track: ConstraintCapableTrack | undefined): PhotoCaptureFailure | undefined {
  if (track === undefined || track.readyState !== 'live') return 'not_ready';
  if (!track.enabled) return 'paused';
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** 等 <video> 的尺寸变成 expected（或任意变化，expected 缺省时），最多 timeoutMs。 */
function waitForVideoSize(video: HTMLVideoElement, previous: { width: number; height: number }, expected: { width?: number; height?: number }, timeoutMs: number): Promise<void> {
  const settled = (): boolean => {
    if (video.videoWidth === 0 || video.videoHeight === 0) return false;
    if (expected.width !== undefined && expected.height !== undefined) {
      return video.videoWidth === expected.width && video.videoHeight === expected.height;
    }
    return video.videoWidth !== previous.width || video.videoHeight !== previous.height;
  };
  if (settled()) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      window.clearInterval(poll);
      video.removeEventListener('resize', onResize);
      resolve();
    };
    const onResize = (): void => {
      if (settled()) finish();
    };
    video.addEventListener('resize', onResize);
    // 'resize' 事件之外再轮询一道：个别 WebKit 版本换档时不派发 resize
    const poll = window.setInterval(onResize, 50);
    const timer = window.setTimeout(finish, timeoutMs);
  });
}

/** 等一帧新画面：有 requestVideoFrameCallback 就等它（真·下一帧），否则等一小段时间。 */
function waitForFreshFrame(video: FrameCallbackVideo, timeoutMs: number): Promise<void> {
  if (typeof video.requestVideoFrameCallback !== 'function') return delay(Math.min(timeoutMs, 120));
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(() => {
      if (typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(handle);
      finish();
    }, timeoutMs);
    const handle = video.requestVideoFrameCallback!(() => finish());
  });
}

/** Blob → base64（不含 data: 前缀）。也给照片「保存」用（取回原图交给后端写进「下载」）。 */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
    } catch {
      resolve(null);
    }
  });
}

/** 把 <video> 当前画面按原尺寸编码成 JPEG（超上限逐级降质量）。导出供单测。 */
export async function encodeVideoFrame(video: HTMLVideoElement, maxBytes: number, onShutter?: () => void): Promise<CapturedPhoto> {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (width === 0 || height === 0) throw new PhotoCaptureError('not_ready', '摄像头画面还没出来。');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (context === null) throw new PhotoCaptureError('encode_failed', '浏览器不支持画布编码。');
  context.drawImage(video, 0, 0, width, height);
  onShutter?.();
  for (const quality of [PHOTO_JPEG_QUALITY, ...PHOTO_FALLBACK_QUALITIES]) {
    const blob = await canvasToJpeg(canvas, quality);
    if (blob === null) throw new PhotoCaptureError('encode_failed', '照片编码失败。');
    if (blob.size <= maxBytes) {
      return { data: await blobToBase64(blob), width, height, bytes: blob.size };
    }
  }
  throw new PhotoCaptureError('too_large', '照片太大，降低质量后仍超过上限。');
}

/**
 * 从摄像头轨道 + 它的预览 <video> 抓一张高清照片（流程见文件头）。
 * 调高 / 复原分辨率失败都不致命：调不高就按当前画面拍，复原失败只是这一路之后保持高分辨率（抓帧照样缩到 ≤1280 再送模型）。
 */
export async function capturePhoto(track: ConstraintCapableTrack, video: HTMLVideoElement, options: CapturePhotoOptions): Promise<CapturedPhoto> {
  const problem = photoTrackProblem(track);
  if (problem === 'paused') throw new PhotoCaptureError('paused', '摄像头画面暂停中（会话正在切换或还没就绪）。');
  if (problem === 'not_ready') throw new PhotoCaptureError('not_ready', '摄像头没有在采集。');
  const upscale = options.upscale !== false && typeof track.applyConstraints === 'function';
  const before = track.getSettings();
  const constraints = track.getConstraints();
  let raised = false;
  if (upscale) {
    try {
      // 超时也按「已调高」处理：晚到的换档照样会生效，最后都要复原
      raised = true;
      await withTimeout(
        track.applyConstraints!({ ...constraints, width: { ideal: PHOTO_IDEAL_SIZE.width }, height: { ideal: PHOTO_IDEAL_SIZE.height } }),
        PHOTO_CONSTRAINT_TIMEOUT_MS,
      );
      const after = track.getSettings();
      await waitForVideoSize(
        video,
        { width: video.videoWidth, height: video.videoHeight },
        { ...(after.width !== undefined ? { width: after.width } : {}), ...(after.height !== undefined ? { height: after.height } : {}) },
        PHOTO_RESIZE_WAIT_MS,
      );
    } catch {
      // 调不高（OverconstrainedError / 不支持）：按当前画面拍，不用复原
      raised = false;
    }
  }
  try {
    await waitForFreshFrame(video as FrameCallbackVideo, PHOTO_FRAME_WAIT_MS);
    return await encodeVideoFrame(video, options.maxBytes, options.onShutter);
  } finally {
    if (raised) {
      const restore: MediaTrackConstraints = { ...constraints };
      // 按换档前的实际宽高恢复，设备提供的尺寸可能与请求值不同。
      if (before.width !== undefined) restore.width = { ideal: before.width };
      if (before.height !== undefined) restore.height = { ideal: before.height };
      // 等复原落定（限时）再返回：调用方串行抓拍，下一张读到的「换档前尺寸」才是原值
      await withTimeout(track.applyConstraints!(restore), PHOTO_CONSTRAINT_TIMEOUT_MS).catch(() => undefined);
    }
  }
}
