/**
 * 桌宠角色包：manifest 类型、内置清单读取、窗口尺寸公式（契约 docs/desktop-pet.md §6）。
 *
 * - 清单 `GET /pet/role-packages/index.json`（`{ roles: RolePackageManifest[] }`，按展示顺序）；Vite 把 public/pet 原样拷进 dist/pet，
 *   admin-server 静态托管为 /pet/...。每个角色的资源根 `baseUrl = /pet/role-packages/<id>`。
 * - manifest 字段沿用原桌宠 RolePackageManifest；`disabled: true` 的条目（原仓库自己标了渲染异常的角色）一律跳过。
 * - **默认角色由清单决定**（`default: true` 的那条，没有就取第一条）：配置留空或写了未知 id 时回落到它并告警，不改配置
 *   （契约 §2「不剔除」）。代码里不写死任何角色 id —— 换一份 index.json 就换一套内置角色。
 * - 尺寸公式 scaledWindowSize 与原桌宠 src/shared/config.ts 逐字一致（单测 test/pet-roles.test.ts 对数值）：
 *   Live2D 基准 medium 420×700 / 角色高 400，orb 基准 320×400 / 132；壳不复制公式，页面算好后用 pet_set_size 请求。
 */

import { petStageRegistry } from './live2d/stage-registry';

/** 内置角色清单地址。 */
export const ROLE_INDEX_URL = '/pet/role-packages/index.json';

export function roleBaseUrl(id: string): string {
  return `/pet/role-packages/${encodeURIComponent(id)}`;
}

export interface RolePackageManifest {
  id: string;
  name: string;
  version: string;
  author?: string;
  license?: string;
  /** 渲染器：live2d（缺省）= Live2D 模型；orb = 灵动圆球（透明 WebP 动画）。 */
  renderer?: 'live2d' | 'orb' | 'custom';
  /** 仅引用本地构建已注册的 renderer id，model 为角色包内相对 JSON 路径。 */
  custom?: { adapter: string; model: string };
  orbArt?: 'nova';
  live2d?: {
    /** 相对角色包目录的模型清单路径（Cubism 4 = *.model3.json；Cubism 2 = *.model.json）。 */
    model: string;
    /** 额外缩放（相对自动 fit），缺省 1。 */
    scale?: number;
    /** 动作组映射（tap 为空串 = 该模型没有点按动作）。 */
    motions?: { idle?: string; tap?: string };
    /** 口型参数 id（缺省 ParamMouthOpenY；Cubism 2 / 旧式模型写 PARAM_MOUTH_OPEN_Y 等原名）。 */
    lipSyncParam?: string;
  };
  voice?: { provider: 'model_default' };
  persona?: {
    /** 人格提示词（桌宠页不使用：会话的人设由 CPM-o Desktop 前台配置决定）。 */
    systemPrompt?: string;
    /** 招呼语：连接期间 notice 里显示。 */
    greeting?: string;
  };
  agent?: { toolsEnabled?: boolean; confirmPolicy?: 'strict' | 'standard' | 'open' };
  theme?: {
    /** 气泡 / 状态点强调色。 */
    accent?: string;
  };
  /** 这一条是本清单的默认角色（配置留空 / 未知 id 时用它）。至多标一条，都没标就取第一条。 */
  default?: boolean;
  /** 原仓库自带的停用标记（渲染异常等）：页面与设置页都跳过。 */
  disabled?: boolean;
  disabledReason?: string;
}

export interface RolePackageInfo extends RolePackageManifest {
  /** 角色包资源根（/pet/role-packages/<id>）。 */
  baseUrl: string;
}

/** manifest 结构校验（原桌宠 validateManifest 原样搬，去掉了导入相关的规则）；返回 null = 合法，否则为原因。 */
export function validateManifest(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null) return 'manifest 不是对象';
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || !m.id) return '缺少 id';
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(m.id)) return 'id 只能包含字母、数字、下划线和连字符，最长 64 字符';
  if (typeof m.name !== 'string' || !m.name) return '缺少 name';
  if (typeof m.version !== 'string') return '缺少 version';
  if (m.renderer !== undefined && m.renderer !== 'live2d' && m.renderer !== 'orb' && m.renderer !== 'custom') return 'renderer 只支持 live2d、orb 或 custom';
  if (m.renderer === 'custom') {
    if (typeof m.custom !== 'object' || m.custom === null) return '缺少 custom';
    const custom = m.custom as Record<string, unknown>;
    if (typeof custom.adapter !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(custom.adapter)) return 'custom.adapter 非法';
    if (typeof custom.model !== 'string' || !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\.json$/i.test(custom.model)) return 'custom.model 路径非法';
    return null;
  }
  // orb 渲染器：独立动图，不需要 live2d 资源
  if (m.renderer === 'orb') return null;
  const live2d = m.live2d as Record<string, unknown> | undefined;
  if (!live2d || typeof live2d.model !== 'string') return '缺少 live2d.model';
  if (live2d.model.includes('..') || live2d.model.startsWith('/')) return 'live2d.model 路径非法';
  if (live2d.scale !== undefined && (typeof live2d.scale !== 'number' || live2d.scale <= 0 || live2d.scale > 5)) return 'live2d.scale 必须在 0~5 之间';
  return null;
}

/** 清单 JSON → 可用角色（跳过非法 / disabled 条目，补 baseUrl）；纯函数，便于单测。 */
export function parseRoleIndex(raw: unknown, hasCustom = petStageRegistry.hasCustom): RolePackageInfo[] {
  const list = typeof raw === 'object' && raw !== null ? (raw as { roles?: unknown }).roles : undefined;
  if (!Array.isArray(list)) return [];
  const roles: RolePackageInfo[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const problem = validateManifest(item);
    if (problem !== null) {
      console.warn(`[pet] 跳过非法角色包：${problem}`, item);
      continue;
    }
    const manifest = item as RolePackageManifest;
    if (manifest.disabled === true || seen.has(manifest.id)) continue;
    if (manifest.renderer === 'custom' && !hasCustom(manifest.custom!.adapter)) {
      console.warn('[pet] 跳过未注册渲染器的角色包', manifest.id);
      continue;
    }
    seen.add(manifest.id);
    roles.push({ ...manifest, baseUrl: roleBaseUrl(manifest.id) });
  }
  return roles;
}

/** 读内置角色清单（失败抛错，由调用方提示）。 */
export async function fetchRoles(fetchImpl: typeof fetch = fetch): Promise<RolePackageInfo[]> {
  const response = await fetchImpl(ROLE_INDEX_URL, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`角色清单读取失败（HTTP ${response.status}）`);
  return parseRoleIndex(await response.json());
}

/** 清单的默认角色：标了 `default: true` 的第一条，都没标就第一条（空清单 → null）。 */
export function defaultRoleOf(roles: readonly RolePackageInfo[]): RolePackageInfo | null {
  return roles.find((role) => role.default === true) ?? roles[0] ?? null;
}

/**
 * 配置的角色 id → 实际使用的角色：找不到（含留空 = 未配置）时回落清单的默认角色；fellBack 供调用方告警。
 * 留空是正常状态（core 的 pet.role 缺省是空串 + blankMeansUnset），不算回落、不告警。
 */
export function resolveRole(roles: readonly RolePackageInfo[], id: string): { role: RolePackageInfo | null; fellBack: boolean } {
  const found = roles.find((role) => role.id === id);
  if (found !== undefined) return { role: found, fellBack: false };
  return { role: defaultRoleOf(roles), fellBack: roles.length > 0 && id.trim() !== '' };
}

// ─── 窗口尺寸（原桌宠 src/shared/config.ts 原样搬） ───────────────────────

export type PetSize = 'small' | 'medium' | 'large';

export interface PetWindowSize {
  width: number;
  height: number;
  petHeight: number;
}

/** 窗口尺寸（逻辑像素）。气泡区在上，宠物画布贴底。三档表保留作基准与快捷档。 */
export const PET_WINDOW_SIZES: Record<PetSize, PetWindowSize> = {
  small: { width: 360, height: 560, petHeight: 300 },
  medium: { width: 420, height: 700, petHeight: 400 },
  large: { width: 500, height: 860, petHeight: 520 },
};

/**
 * 灵动圆球使用原来的窗口基准，舞台在 PetApp 中分配给圆球和下方字幕。
 */
export const ORB_WINDOW_SIZES: Record<PetSize, PetWindowSize> = {
  small: { width: 300, height: 360, petHeight: 96 },
  medium: { width: 320, height: 400, petHeight: 132 },
  large: { width: 360, height: 460, petHeight: 190 },
};

export function windowSizesFor(renderer?: string): Record<PetSize, PetWindowSize> {
  return renderer === 'orb' ? ORB_WINDOW_SIZES : PET_WINDOW_SIZES;
}

/** 角色缩放范围（%，与 core pet 插件 PET_SCALE_MIN/MAX 同值）。 */
export const PET_SCALE_MIN = 50;
export const PET_SCALE_MAX = 300;

/** 界面缩放（uiScale）范围（%，与 core PET_UI_SCALE_MIN/MAX 同值）：页面以 CSS zoom 施加在 .pet-overlay。 */
export const UI_SCALE_MIN = 70;
export const UI_SCALE_MAX = 160;

/**
 * 按连续缩放计算窗口尺寸：以各渲染器的 medium 为基准整体缩放；
 * 宽度保底 300 保证气泡可读，气泡区（overlay）基准高 ≈300（Live2D）/ ≈268（orb）。
 * overlay 与宽度保底须乘 uiScale——页面用 CSS zoom 放大 UI，若窗口不同步放大，气泡 / 卡片会超出固定预算被裁掉。
 * 超高时由壳 clamp 到工作区（pet_set_size：高度不超过工作区高 − 8），页面 petHeight 自适应。
 */
export function scaledWindowSize(renderer: string | undefined, scale: number, uiScale = 100): PetWindowSize {
  const base = windowSizesFor(renderer).medium;
  const k = Math.min(PET_SCALE_MAX, Math.max(PET_SCALE_MIN, scale || 100)) / 100;
  const ui = Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, uiScale || 100)) / 100;
  const overlay = Math.round((base.height - base.petHeight) * ui);
  const petHeight = Math.round(base.petHeight * k);
  return {
    width: Math.max(Math.round(300 * ui), Math.round(base.width * k)),
    height: petHeight + overlay,
    petHeight,
  };
}
