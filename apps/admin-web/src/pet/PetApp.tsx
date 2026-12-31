/**
 * 桌宠页（契约 docs/desktop-pet.md §1 / §5 / §7 / §8；自原桌宠 renderer/pet/App.tsx 移植的状态编排）：
 * - 配置 `pet` namespace（useConfig('pet') 读；写走 updateConfigNamespace('pet', …)，配置文件锁定的键提示「该项由配置文件锁定」）；
 *   配置没有推送通道（主面板设置页改了桌宠配置）：pet 查询按 3 秒间隔刷新（main.tsx 里 setQueryDefaults）。
 * - 会话 = 主界面同一个 useInteractionSessionStore（本页自己的一份 store 实例：开始 / 结束 / 打断 / 静音 / 文本）；
 *   状态机见 status.ts，开始 / 结束 / 气泡取数见 session.ts；会话归属（主面板持有 → 点按显示主面板）走管理 WS。
 * - 点按 / 右键按 pet.mouseScheme 分派（handleTap / handleSecondary，与原桌宠同三种方案）；右键菜单走壳原生菜单
 *   （浏览器里退化为页内菜单），菜单命令经 window.__cpmPet.onCommand 回到这里。
 * - 窗口尺寸：按角色渲染器与 pet.scale / pet.uiScale 算好后 pet_set_size（配置变了也调）；启动时按窗口位置恢复贴顶翻转与贴边平移。
 * - 角色切换：空闲立即切；会话中先结束会话再切（有进行中后台任务时先弹二选一）；加载失败保留当前角色并提示。
 * - 喊名字开始对话（pet.wakeToTalk，契约 §11）：待机且没有任何语音会话时开裸采集麦克风等唤醒词（useWakeToTalk / wake.ts），
 *   听到就播一下点按动作再开会话（与点按开始同一个 startSession，同样受单通道约束）；状态条附注武装状态（文案走 i18n）。
 * - 桌宠模式（pet.mode）：duplex = 上面这套语音对话（原样不动）；cua = 只操作电脑（useCuaMode / cua.ts）——左键开始 / 再点停止听指令，
 *   没有口播，气泡换成逐步进度（CuaFeed）；喊名字同样开始听指令；右键菜单「模式」切换（进行中的对话先结束）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ConfigNamespaceDescriptor, UserPromptResponse } from '@cpmo/protocol';
import { updateConfigNamespace } from '../api/admin';
import { ApiError } from '../api/http';
import { useConfig } from '../hooks/useConfig';
import { useMessages } from '../i18n/messages';
import { readSessionMicLevel, selectFollowing, sendCuaAnswer, useInteractionSessionStore } from '../store/interactionSession';
import { usePrompts } from '../store/prompts';
import {
  BrowserMenu,
  Bubble,
  CuaFeed,
  EndButton,
  EndChoiceCard,
  MicButton,
  NoticeBar,
  OrbMessageFrame,
  PromptMiniCard,
  StatusChip,
  TaskBadge,
  TextInput,
} from './Bubbles';
import { CuaQuestionCard } from './CuaQuestionCard';
import { cuaCaption, deriveCuaPetStatus } from './cua';
import { createPointerBridge, usePassthroughRouting, usePetContextMenu, FLIP_HYSTERESIS_PX } from './gestures';
import { PetCanvas } from './live2d/PetCanvas';
import { petStageKey } from './live2d/stage-registry';
import { MicPicker } from './MicPicker';
import { OrbCanvas } from './orb/OrbCanvas';
import { selectOrbActivity } from './orb/activity';
import { PET_SCALE_MAX, PET_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_MIN, fetchRoles, resolveRole, scaledWindowSize, type RolePackageInfo } from './roles';
import {
  INACTIVE_LIVE,
  endSession,
  requiresEndChoice,
  selectBubbles,
  selectOrbBubbles,
  selectLiveDelegations,
  startAdminFeed,
  startSession,
  type InteractionLiveState,
  type PetBubble,
} from './session';
import {
  PET_MENU_MODE_PREFIX,
  PET_MENU_PIN_PREFIX,
  PET_MENU_ROLE_PREFIX,
  PET_MENU_SCALE_PREFIX,
  PET_MENU_ID,
  PET_ROUTE_CHAT,
  getPetShell,
  isPetMode,
  isPetPinMode,
  type PetBrowserMenu,
  type PetMenuArgs,
  type PetMode,
  type PetPinMode,
} from './shell';
import { derivePetStatus } from './status';
import { useCuaMode } from './useCua';
import { useWakeToTalk } from './useWakeToTalk';
import { wakeChipLabel } from './wake';

// ─── 配置（契约 §2） ──────────────────────────────────────────

const PET_MOUSE_SCHEMES = ['left_start_right_menu', 'left_start_right_stop', 'left_toggle_right_menu'] as const;
type PetMouseScheme = (typeof PET_MOUSE_SCHEMES)[number];

interface PetConfig {
  enabled: boolean;
  role: string;
  scale: number;
  uiScale: number;
  pinMode: PetPinMode;
  mouseScheme: PetMouseScheme;
  animationStrength: number;
  followMouse: boolean;
  followRange: number;
  bubbleSeconds: number;
  reduceMotion: boolean;
  startWithMainHidden: boolean;
  /** 喊名字开始对话（契约 §11；默认关）。 */
  wakeToTalk: boolean;
  /** 桌宠模式（默认 duplex = 语音对话；cua = 只操作电脑）。 */
  mode: PetMode;
}

const PET_DEFAULTS: PetConfig = {
  enabled: true,
  // 空串 = 未配置（core 的 pet.role 缺省同此）：resolveRole 回落到清单里的默认角色，代码不写死角色 id
  role: '',
  scale: 100,
  uiScale: 100,
  pinMode: 'always_on_top',
  mouseScheme: 'left_start_right_menu',
  animationStrength: 70,
  followMouse: true,
  followRange: 500,
  bubbleSeconds: 8,
  reduceMotion: false,
  startWithMainHidden: false,
  wakeToTalk: false,
  mode: 'duplex',
};

function numberIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

/** descriptor → 桌宠配置（缺字段 / 类型不对按契约默认；服务端没有 pet 插件时整体按默认）+ 配置文件锁定的键。 */
function readPetConfig(descriptor: ConfigNamespaceDescriptor | undefined): { config: PetConfig; locked: ReadonlySet<string> } {
  const values = new Map<string, unknown>();
  const locked = new Set<string>();
  for (const field of descriptor?.fields ?? []) {
    values.set(field.key, field.value);
    if (field.source === 'file') locked.add(field.key);
  }
  const bool = (key: keyof PetConfig): boolean => {
    const value = values.get(key);
    return typeof value === 'boolean' ? value : (PET_DEFAULTS[key] as boolean);
  };
  const role = values.get('role');
  const pinMode = values.get('pinMode');
  const scheme = values.get('mouseScheme');
  const mode = values.get('mode');
  return {
    config: {
      enabled: bool('enabled'),
      role: typeof role === 'string' && role !== '' ? role : PET_DEFAULTS.role,
      scale: numberIn(values.get('scale'), PET_SCALE_MIN, PET_SCALE_MAX, PET_DEFAULTS.scale),
      uiScale: numberIn(values.get('uiScale'), UI_SCALE_MIN, UI_SCALE_MAX, PET_DEFAULTS.uiScale),
      pinMode: isPetPinMode(pinMode) ? pinMode : PET_DEFAULTS.pinMode,
      mouseScheme: (PET_MOUSE_SCHEMES as readonly unknown[]).includes(scheme) ? (scheme as PetMouseScheme) : PET_DEFAULTS.mouseScheme,
      animationStrength: numberIn(values.get('animationStrength'), 0, 100, PET_DEFAULTS.animationStrength),
      followMouse: bool('followMouse'),
      followRange: numberIn(values.get('followRange'), 100, 3000, PET_DEFAULTS.followRange),
      bubbleSeconds: numberIn(values.get('bubbleSeconds'), 2, 60, PET_DEFAULTS.bubbleSeconds),
      reduceMotion: bool('reduceMotion'),
      startWithMainHidden: bool('startWithMainHidden'),
      wakeToTalk: bool('wakeToTalk'),
      mode: isPetMode(mode) ? mode : PET_DEFAULTS.mode,
    },
    locked,
  };
}

// ─── 页内小工具 ───────────────────────────────────────────────

/** 贴边内容平移落盘（页面侧记忆；窗口位置由壳记在 pet-state.json）。 */
const HSHIFT_STORAGE_KEY = 'cpm-pet.hShift.v1';

function loadHShift(): number {
  try {
    const value = Number(window.localStorage.getItem(HSHIFT_STORAGE_KEY) ?? '0');
    return Number.isFinite(value) ? Math.round(value) : 0;
  } catch {
    return 0;
  }
}

function saveHShift(px: number): void {
  try {
    if (px === 0) window.localStorage.removeItem(HSHIFT_STORAGE_KEY);
    else window.localStorage.setItem(HSHIFT_STORAGE_KEY, String(Math.round(px)));
  } catch {
    // 存不下（隐私模式等）：只是重启后不恢复平移
  }
}

/** 系统「减少动态效果」（跟随系统设置变化，不只在挂载时读一次）。 */
function usePrefersReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return undefined;
    const onChange = (event: MediaQueryListEvent): void => setReduced(event.matches);
    setReduced(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

/** 一条提示若干秒后自动消失（text 变了重新计时）。 */
function useAutoClear<T>(value: T | null, ms: number, clear: () => void): void {
  useEffect(() => {
    if (value === null || value === '') return undefined;
    const timer = window.setTimeout(clear, ms);
    return () => window.clearTimeout(timer);
  }, [value, ms, clear]);
}

/** 已收起的气泡（按条目 id + 文本记：同一条目后来又长了字会重新出现，与原桌宠 collapseTurn 后来新增量的表现一致）。 */
interface HiddenMark {
  id: number;
  text: string;
}

function visibleBubble(bubble: PetBubble | null, mark: HiddenMark | undefined): PetBubble | null {
  if (bubble === null || mark === undefined) return bubble;
  if (bubble.id < mark.id || (bubble.id === mark.id && bubble.text === mark.text)) return null;
  return bubble;
}

function markOf(bubble: PetBubble | null): HiddenMark | undefined {
  return bubble !== null ? { id: bubble.id, text: bubble.text } : undefined;
}

/** 自己结束会话后，会话归属广播（active=false）到达前的宽限：免得闪一下「会话进行中（主面板）」。 */
const OWN_END_GRACE_MS = 2_500;

/** 结束二选一（有进行中后台任务时）；after = 结束后再做的事（如切角色）。 */
interface EndChoiceState {
  hint?: string;
  after?: () => void;
}

/** 开发：?hit=1 显示命中区域（alpha mask / 圆 / data-interactive 元素）。 */
const SHOW_HIT_AREA = (() => {
  try {
    return new URLSearchParams(window.location.search).get('hit') === '1';
  } catch {
    return false;
  }
})();

/** 开发：逐帧框出所有 [data-interactive] 元素（这些区域会拦截鼠标、挡住后面的窗口）。 */
function InteractiveDebugLayer(): JSX.Element {
  const layerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return undefined;
    let frame = 0;
    const tick = (): void => {
      const elements = Array.from(document.querySelectorAll<HTMLElement>('[data-interactive]'));
      while (layer.children.length < elements.length) {
        const box = document.createElement('div');
        box.className = 'hit-debug hit-debug-ui';
        layer.appendChild(box);
      }
      while (layer.children.length > elements.length) layer.removeChild(layer.lastChild as Node);
      elements.forEach((element, index) => {
        const box = layer.children[index] as HTMLElement;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          box.style.display = 'none';
          return;
        }
        box.style.display = 'block';
        box.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        box.dataset['size'] = rect.width >= 60 ? `${Math.round(rect.width)}×${Math.round(rect.height)}` : '';
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);
  return <div className="hit-debug-layer" ref={layerRef} />;
}

// ─── 页面 ────────────────────────────────────────────────────

export function PetApp(): JSX.Element {
  const shell = getPetShell();
  const queryClient = useQueryClient();
  // 桌宠页文案（界面语言）：状态机 / 菜单 / 提示都从这里取
  const messages = useMessages();
  const noticeWords = messages.pet.notice;
  const configQuery = useConfig('pet');
  const { config: cfg, locked } = useMemo(() => readPetConfig(configQuery.data), [configQuery.data]);
  const configReady = configQuery.isSuccess || configQuery.isError;

  // 角色清单
  const [roles, setRoles] = useState<RolePackageInfo[]>([]);
  const [roleError, setRoleError] = useState('');
  useEffect(() => {
    let cancelled = false;
    fetchRoles()
      .then((list) => {
        if (cancelled) return;
        setRoles(list);
        if (list.length === 0) setRoleError(noticeWords.noRoles);
      })
      .catch((error: unknown) => {
        if (!cancelled) setRoleError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [noticeWords]);
  const { role: activeRole, fellBack } = useMemo(() => resolveRole(roles, cfg.role), [roles, cfg.role]);
  useEffect(() => {
    if (fellBack && activeRole !== null) console.warn(`[pet] 未知角色「${cfg.role}」，回落到「${activeRole.id}」`);
  }, [fellBack, activeRole, cfg.role]);

  // 会话 store
  const status = useInteractionSessionStore((state) => state.status);
  const storeError = useInteractionSessionStore((state) => state.error);
  const session = useInteractionSessionStore((state) => state.session);
  const transcript = useInteractionSessionStore((state) => state.transcript);
  const lane = useInteractionSessionStore((state) => state.units.at(-1)?.lane);
  const delegations = useInteractionSessionStore((state) => state.delegations);
  const muted = useInteractionSessionStore((state) => state.muted);
  const micLevel = useInteractionSessionStore((state) => state.micLevel);
  const speaking = useInteractionSessionStore((state) => state.speaking);
  const promptQueue = usePrompts((state) => state.queue);

  // 会话归属（§8）：自己刚结束会话的宽限期内，归属未知的 active 不算「主面板持有」
  const [live, setLive] = useState<InteractionLiveState>(INACTIVE_LIVE);
  // follow：主面板持有会话时跟随显示它的气泡（store.followed；同一个 reducer，见 store/liveFollow）
  useEffect(() => startAdminFeed({ onLive: setLive, follow: true }), []);
  // 只取布尔（selectFollowing）：followed 换对象不该让桌宠重渲染
  const following = useInteractionSessionStore(selectFollowing);
  const [ownEndedRecently, setOwnEndedRecently] = useState(false);
  const prevStatusRef = useRef(status);
  useEffect(() => {
    const previous = prevStatusRef.current;
    prevStatusRef.current = status;
    if (previous === 'idle' || status !== 'idle') return undefined;
    setOwnEndedRecently(true);
    const timer = window.setTimeout(() => setOwnEndedRecently(false), OWN_END_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [status]);
  // 跟随中时 store 里的 session 就是主面板那条（id 相同），不能拿它当「自己的会话」——followed 非空即别处持有
  const ownSessionId = following ? undefined : session?.sessionId;
  const liveElsewhere =
    status === 'idle' &&
    live.active &&
    (following || (live.sessionId !== undefined && ownSessionId !== undefined ? live.sessionId !== ownSessionId : !ownEndedRecently));

  // 状态机
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const liveDelegations = useMemo(() => selectLiveDelegations(delegations), [delegations]);
  // 只操作电脑模式（duplex 模式下 enabled=false：不开任何通道、不碰语音对话会话）
  const cuaMode = cfg.mode === 'cua';
  const cua = useCuaMode({ enabled: cuaMode, bubbleSeconds: cfg.bubbleSeconds });
  const cuaRef = useRef(cua);
  cuaRef.current = cua;
  const duplexView = derivePetStatus(
    {
      connection: status,
      connectionError: storeError !== null && storeError !== dismissedError ? storeError : null,
      session,
      playing: speaking,
      liveDelegations: liveDelegations.length,
      lane,
      muted,
      liveElsewhere,
    },
    messages.pet.status,
  );
  const view = cuaMode ? deriveCuaPetStatus(duplexView, cua.phase, cua.route, cua.view, messages.pet.cua) : duplexView;

  // 布局状态：贴顶翻转 / 水平翻转 / 贴边内容平移（拖拽期高频更新走 ref + 直改 style，同时同步进 state）
  const [flipped, setFlipped] = useState(false);
  const [hFlipped, setHFlipped] = useState(false);
  const stageShiftRef = useRef<HTMLDivElement | null>(null);
  const hShiftRef = useRef(0);
  const [hShift, setHShift] = useState(0);
  const getHShift = useCallback(() => hShiftRef.current, []);
  const onHShift = useCallback((px: number, commit: boolean) => {
    hShiftRef.current = px;
    if (stageShiftRef.current) stageShiftRef.current.style.transform = px ? `translateX(${px}px)` : '';
    setHShift(px);
    if (commit) saveHShift(px);
  }, []);
  const [winHeight, setWinHeight] = useState(window.innerHeight);
  useEffect(() => {
    const onResize = (): void => setWinHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 窗口尺寸：按角色渲染器与缩放请求（配置读到之后；配置变了再请求）；首次请求后按窗口位置恢复翻转与平移
  const renderer = activeRole?.renderer;
  const hasRole = activeRole !== null;
  const winSize = useMemo(() => scaledWindowSize(renderer, cfg.scale, cfg.uiScale), [renderer, cfg.scale, cfg.uiScale]);
  // 圆球与两行字幕一起锚定，翻转时只交换确认卡片的位置。
  const orbMode = renderer === 'orb';
  const nova = orbMode && activeRole?.orbArt === 'nova';
  const uiBudget = Math.round((orbMode ? 140 : 180) * (cfg.uiScale / 100));
  const captionHeight = Math.ceil(48 * cfg.uiScale / 100);
  const stageHeight = orbMode ? Math.round(winSize.petHeight * 0.72) + captionHeight + 16 : winSize.petHeight;
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!configReady || !hasRole) return undefined;
    let cancelled = false;
    void shell.setSize(winSize.width, winSize.height).then(async () => {
      if (cancelled || restoredRef.current) return;
      restoredRef.current = true;
      if (!shell.native) return; // 浏览器：窗口位置没有意义，保持默认布局
      const layout = await shell.getLayout();
      if (cancelled) return;
      const petHeight = Math.min(stageHeight, layout.height - uiBudget);
      const overlay = layout.height - petHeight;
      // 窗口贴顶 = 上次以翻转形态收尾
      setFlipped(layout.y < layout.workAreaY + overlay - FLIP_HYSTERESIS_PX);
      const saved = loadHShift();
      setHFlipped(layout.x + layout.width > layout.workAreaX + layout.workAreaW || saved < 0);
      onHShift(saved, false);
    });
    return () => {
      cancelled = true;
    };
  }, [shell, configReady, hasRole, winSize.width, winSize.height, stageHeight, uiBudget, onHShift]);

  const prefersReduced = usePrefersReducedMotion();
  const reduceMotion = cfg.reduceMotion || prefersReduced;
  const accent = activeRole?.theme?.accent ?? '#0a84ff';

  // 提示：角色加载失败（12 秒）/ 切换提示（4 秒）/ 配置写入结果（5 秒）
  const [switchHint, setSwitchHint] = useState('');
  const [configNotice, setConfigNotice] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  useAutoClear(roleError, 12_000, useCallback(() => setRoleError(''), []));
  useAutoClear(switchHint, 4_000, useCallback(() => setSwitchHint(''), []));
  useAutoClear(configNotice, 5_000, useCallback(() => setConfigNotice(null), []));

  // 配置写入（菜单的角色 / 大小 / 置顶）
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const writeConfig = useCallback(
    async (values: Partial<PetConfig>): Promise<void> => {
      if (Object.keys(values).some((key) => lockedRef.current.has(key))) {
        setConfigNotice({ text: noticeWords.lockedKey, tone: 'info' });
        return;
      }
      try {
        await updateConfigNamespace('pet', values);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (error instanceof ApiError && error.status === 400 && text.includes('配置文件')) setConfigNotice({ text: noticeWords.lockedKey, tone: 'info' });
        else if (error instanceof ApiError && error.status === 404) setConfigNotice({ text: noticeWords.noPetConfig, tone: 'error' });
        else setConfigNotice({ text: noticeWords.saveFailed(text), tone: 'error' });
      } finally {
        void queryClient.invalidateQueries({ queryKey: ['config'] });
      }
    },
    [queryClient, noticeWords],
  );

  // 结束会话（有进行中后台任务 → 二选一）
  const [endChoice, setEndChoice] = useState<EndChoiceState | null>(null);
  const [endBusy, setEndBusy] = useState(false);
  const requestEnd = useCallback((choice: EndChoiceState = {}) => {
    const state = useInteractionSessionStore.getState();
    if (state.status === 'idle') {
      choice.after?.();
      return;
    }
    if (requiresEndChoice(state.delegations)) {
      setEndChoice(choice);
      return;
    }
    void endSession();
    choice.after?.();
  }, []);
  const chooseEnd = useCallback(
    async (mode: 'keep' | 'stop'): Promise<void> => {
      const after = endChoice?.after;
      setEndBusy(true);
      try {
        await endSession(mode === 'keep' ? { keepBackground: true } : { stopTasks: true });
      } finally {
        setEndBusy(false);
        setEndChoice(null);
      }
      after?.();
    },
    [endChoice],
  );
  // 二选一开着时会话自己结束了（服务端关闭等）：收起卡片，把要做的事做掉
  useEffect(() => {
    if (status !== 'idle' || endChoice === null || endBusy) return;
    const after = endChoice.after;
    setEndChoice(null);
    after?.();
  }, [status, endChoice, endBusy]);

  // 角色切换：空闲立即切；会话中先结束会话再切
  const requestRoleSwitch = useCallback(
    (roleId: string) => {
      if (!roles.some((role) => role.id === roleId) || roleId === activeRole?.id) return;
      const apply = (): void => void writeConfig({ role: roleId });
      if (useInteractionSessionStore.getState().status === 'idle') {
        apply();
        return;
      }
      if (requiresEndChoice(useInteractionSessionStore.getState().delegations)) {
        requestEnd({ hint: noticeWords.roleSwitchEndFirst, after: apply });
        return;
      }
      setSwitchHint(noticeWords.roleSwitchEnded);
      requestEnd({ after: apply });
    },
    [roles, activeRole?.id, writeConfig, requestEnd, noticeWords],
  );

  // 主面板可见性：页面只能尽力估计（初值按 startWithMainHidden；页面自己 show 时置 true）——壳以自己的窗口状态为准
  const mainVisibleRef = useRef<boolean | null>(null);
  if (mainVisibleRef.current === null && configReady) mainVisibleRef.current = !cfg.startWithMainHidden;
  const showMain = useCallback(
    (route?: string) => {
      mainVisibleRef.current = true;
      shell.showMain(route);
    },
    [shell],
  );

  const latest = useRef({ view, cfg, roles, activeRole });
  latest.current = { view, cfg, roles, activeRole };

  const menuArgs = useCallback((): PetMenuArgs => {
    const { view: current, cfg: config, roles: list, activeRole: role } = latest.current;
    const state = useInteractionSessionStore.getState();
    const cuaNow = config.mode === 'cua' ? cuaRef.current : undefined;
    return {
      active: cuaNow !== undefined ? cuaNow.phase !== 'off' || state.status !== 'idle' : state.status !== 'idle',
      muted: state.muted,
      // cua 模式没有口播：「打断」= 取消正在执行的指令
      speaking: cuaNow !== undefined ? cuaNow.view.steps.some((step) => step.status === 'running') || cuaNow.view.planning : current.status === 'speaking',
      mainVisible: mainVisibleRef.current ?? true,
      pinMode: config.pinMode,
      scale: config.scale,
      role: role?.id ?? config.role,
      roles: list.map((item) => ({ id: item.id, name: item.name })),
      mode: config.mode,
    };
  }, []);
  const popupMenu = useCallback(() => shell.popupMenu(menuArgs(), messages.pet.menu), [shell, menuArgs, messages]);

  // 左键点按：按鼠标交互方案分派
  const handleTap = useCallback(() => {
    const { view: current, cfg: config } = latest.current;
    if (current.heldByMain) {
      showMain(PET_ROUTE_CHAT);
      return;
    }
    // 只操作电脑：左键开始听指令 / 再点停止（三种鼠标方案相同；报错时点一下也是收掉）
    if (config.mode === 'cua') {
      if (!current.active) {
        setDismissedError(null);
        cuaRef.current.start();
      } else cuaRef.current.stop();
      return;
    }
    if (!current.active) {
      setDismissedError(null);
      void startSession();
      return;
    }
    // 本页这条会话报错了（通道被占用 / 连接断开…）：点一下收掉，再点重开
    if (current.status === 'error') {
      requestEnd();
      return;
    }
    if (config.mouseScheme === 'left_toggle_right_menu') {
      requestEnd();
      return;
    }
    if (current.status === 'speaking') useInteractionSessionStore.getState().interrupt();
  }, [showMain, requestEnd]);

  // 喊名字开始对话：武装条件已保证待机且没有任何语音会话，这里按最新状态再核一遍（单通道：不抢主面板的会话）；
  // 唤醒动作复用点按反馈（Live2D tap 动作 / 圆球脉冲），wakeSignal 每次唤醒加一
  const [wakeSignal, setWakeSignal] = useState(0);
  const handleWake = useCallback(() => {
    const { view: current, cfg: config } = latest.current;
    if (current.active || current.heldByMain) return;
    setWakeSignal((count) => count + 1);
    setDismissedError(null);
    if (config.mode === 'cua') cuaRef.current.start();
    else void startSession();
  }, []);
  const wake = useWakeToTalk({
    // cua 模式 asr 路线自己开麦克风、不经会话 store：通道开着时也要解除唤醒武装（同一时刻只有一路声音）
    enabled: cfg.wakeToTalk && !(cuaMode && cua.phase !== 'off'),
    petVisible: cfg.enabled && cfg.pinMode !== 'hidden',
    liveActive: live.active,
    onWake: handleWake,
  });
  const chipLabel = (view.status === 'idle' ? wakeChipLabel(wake, messages.pet.wake) : undefined) ?? view.label;

  // 右键（命中角色）：按方案分派（菜单 / 结束会话；无会话时始终弹菜单保证设置入口）
  const handleSecondary = useCallback(() => {
    const { view: current, cfg: config } = latest.current;
    if (config.mouseScheme === 'left_start_right_stop' && current.active) {
      if (config.mode === 'cua') cuaRef.current.stop();
      else requestEnd();
      return;
    }
    popupMenu();
  }, [requestEnd, popupMenu]);

  // 模式切换：写 pet.mode；语音对话进行中先结束（有进行中后台任务时先弹二选一）；cua 通道直接关
  const requestModeSwitch = useCallback(
    (mode: PetMode) => {
      const { cfg: config } = latest.current;
      if (mode === config.mode) return;
      if (lockedRef.current.has('mode')) {
        setConfigNotice({ text: noticeWords.lockedKey, tone: 'info' });
        return;
      }
      const apply = (): void => void writeConfig({ mode });
      if (config.mode === 'cua') {
        cuaRef.current.stop();
        apply();
        return;
      }
      const state = useInteractionSessionStore.getState();
      if (state.status === 'idle') {
        apply();
        return;
      }
      if (requiresEndChoice(state.delegations)) {
        requestEnd({ hint: noticeWords.modeSwitchEndFirst, after: apply });
        return;
      }
      setSwitchHint(noticeWords.modeSwitchEnded);
      requestEnd({ after: apply });
    },
    [writeConfig, requestEnd, noticeWords],
  );

  // 菜单命令（壳原生菜单 / 页内菜单都从这里进；壳自己处理的项不在这里重复处理）
  const handleCommand = useCallback(
    (id: string) => {
      const { view: current, cfg: config } = latest.current;
      const store = useInteractionSessionStore.getState();
      if (id.startsWith(PET_MENU_MODE_PREFIX)) {
        const mode = id.slice(PET_MENU_MODE_PREFIX.length);
        if (isPetMode(mode)) requestModeSwitch(mode);
        return;
      }
      if (config.mode === 'cua' && (id === PET_MENU_ID.toggleConversation || id === PET_MENU_ID.interrupt)) {
        if (id === PET_MENU_ID.interrupt) cuaRef.current.cancel();
        else if (current.active) cuaRef.current.stop();
        else if (current.heldByMain) showMain(PET_ROUTE_CHAT);
        else {
          setDismissedError(null);
          cuaRef.current.start();
        }
        return;
      }
      if (id === PET_MENU_ID.toggleConversation) {
        if (current.active) requestEnd();
        else if (current.heldByMain) showMain(PET_ROUTE_CHAT);
        else {
          setDismissedError(null);
          void startSession();
        }
        return;
      }
      if (id === PET_MENU_ID.interrupt) {
        if (current.status === 'speaking') store.interrupt();
        return;
      }
      if (id === PET_MENU_ID.toggleMute) {
        if (store.status !== 'idle') store.setMuted(!store.muted);
        return;
      }
      if (id.startsWith(PET_MENU_ROLE_PREFIX)) {
        requestRoleSwitch(id.slice(PET_MENU_ROLE_PREFIX.length));
        return;
      }
      if (id.startsWith(PET_MENU_SCALE_PREFIX)) {
        const scale = Number(id.slice(PET_MENU_SCALE_PREFIX.length));
        if (Number.isInteger(scale) && scale >= PET_SCALE_MIN && scale <= PET_SCALE_MAX) void writeConfig({ scale });
        return;
      }
      if (id.startsWith(PET_MENU_PIN_PREFIX)) {
        const pinMode = id.slice(PET_MENU_PIN_PREFIX.length);
        if (isPetPinMode(pinMode)) void writeConfig({ pinMode });
      }
      // toggle-main / open-chat / open-settings / quit：壳处理（契约 §5）
    },
    [requestEnd, showMain, requestRoleSwitch, writeConfig, requestModeSwitch],
  );
  const handleCommandRef = useRef(handleCommand);
  handleCommandRef.current = handleCommand;
  useEffect(() => shell.onCommand((id) => handleCommandRef.current(id)), [shell]);

  // 浏览器退化的页内菜单
  const [browserMenu, setBrowserMenu] = useState<PetBrowserMenu | null>(null);
  useEffect(() => shell.onBrowserMenu(setBrowserMenu), [shell]);
  const closeBrowserMenu = useCallback(() => setBrowserMenu(null), []);

  // 穿透路由 + 右键（全局）
  const pointer = useRef(createPointerBridge());
  usePassthroughRouting(shell, pointer);
  usePetContextMenu(pointer, { onSecondary: handleSecondary, onMenu: popupMenu });

  // 气泡：回合结束 / 会话结束后 bubbleSeconds 秒收起（原 collapseTurn 语义）；也可单条手动关
  const bubbles = useMemo(() => orbMode ? selectOrbBubbles(transcript) : selectBubbles(transcript), [orbMode, transcript]);
  const [hidden, setHidden] = useState<{ user?: HiddenMark; assistant?: HiddenMark }>({});
  const userBubble = visibleBubble(bubbles.user, hidden.user);
  const assistantBubble = visibleBubble(bubbles.assistant, hidden.assistant);
  // 主面板持有：跟随显示的气泡还在流式（打字光标）时不计时收起，收口后再按 bubbleSeconds 收
  const streamingFollowed = assistantBubble?.streaming === true || userBubble?.streaming === true;
  const settled =
    view.status === 'idle' ||
    view.status === 'error' ||
    (view.heldByMain && !streamingFollowed) ||
    (assistantBubble !== null && !assistantBubble.streaming && (view.status === 'listening' || (orbMode && !speaking)));
  useEffect(() => {
    if ((userBubble === null && assistantBubble === null) || !settled) return undefined;
    const timer = window.setTimeout(() => setHidden({ user: markOf(bubbles.user), assistant: markOf(bubbles.assistant) }), cfg.bubbleSeconds * 1000);
    return () => window.clearTimeout(timer);
    // 按显示内容重新计时（对象引用每次增量都变）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userBubble?.id, userBubble?.text, assistantBubble?.id, assistantBubble?.text, settled, cfg.bubbleSeconds]);

  // 通知（一次只出一条）：角色加载失败 > 切换提示 > 配置写入结果 > 会话异常原因 > 连接期间的招呼语
  const errorText = view.status === 'error' ? (view.errorText ?? '') : '';
  const greeting = !orbMode && !cuaMode && view.status === 'connecting' ? (activeRole?.persona?.greeting ?? '') : '';
  let notice: { text: string; tone: 'info' | 'error'; dismiss?: () => void } | null = null;
  if (roleError !== '') notice = { text: roleError, tone: 'error', dismiss: () => setRoleError('') };
  else if (switchHint !== '') notice = { text: switchHint, tone: 'info', dismiss: () => setSwitchHint('') };
  else if (configNotice !== null) notice = { ...configNotice, dismiss: () => setConfigNotice(null) };
  else if (cuaMode && cua.notice !== null) notice = { text: cua.notice, tone: 'error', dismiss: cua.dismissNotice };
  else if (errorText !== '') {
    // 连接层报错（会话没建起来）可以关掉提示回到待机；会话里的报错点角色收掉会话
    const failure = storeError;
    notice = { text: errorText, tone: 'error', ...(!view.active && failure !== null ? { dismiss: () => setDismissedError(failure) } : {}) };
  } else if (greeting !== '') notice = { text: greeting, tone: 'info' };

  const prompt = promptQueue[0];
  const respondPrompt = useCallback((id: string, response: UserPromptResponse) => {
    void usePrompts.getState().respond(id, response);
  }, []);
  const expirePrompt = useCallback((id: string) => usePrompts.getState().remove(id), []);

  const taskMessages = useInteractionSessionStore((state) => orbMode ? state.delegationMessages : undefined);
  const lastAction = useInteractionSessionStore((state) => orbMode ? state.delegationActions.at(-1) : undefined);
  const [expiredAt, setExpiredAt] = useState(0);
  const activity = useMemo(() => {
    if (!taskMessages || view.status === 'connecting' || view.status === 'error') return undefined;
    return selectOrbActivity(delegations, taskMessages, lastAction, view.active || following ? lane : undefined,
      messages.activity, Math.max(Date.now(), expiredAt));
  }, [taskMessages, lastAction, delegations, view.status, view.active, following, lane, messages.activity, expiredAt]);
  const expiresAt = activity?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return undefined;
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  if (!configReady) return <div className="pet-root" />;

  // 期望舞台高按缩放算；窗口被工作区 clamp 时自适应缩小（气泡区保底 180 是 zoom 前的 CSS px，乘 uiScale 换算）
  const petHeight = Math.max(0, Math.min(stageHeight, winHeight - uiBudget));
  const textChannel = session?.textChannel !== false;
  const inputPaused = session?.switching === true || session?.active === false;
  const orbSize = Math.max(0, petHeight - captionHeight - 16);
  const orbActivity = notice || cuaMode ? undefined : activity?.label;
  const orbLabel = view.status === 'idle' && chipLabel === view.label ? (cuaMode ? messages.pet.orb.tapToCommand : messages.pet.orb.tapToTalk) : chipLabel;
  const orbText = cuaMode
    ? (notice?.text ?? (cuaCaption(cua.view, messages.pet.cua) || orbLabel))
    : (notice?.text ?? (view.status === 'connecting' ? orbLabel : assistantBubble?.text.trim() || (orbActivity ? '' : orbLabel)));
  // 只操作电脑：通道在听时可以键入指令（asr = cua.text；o5 = 会话文本通道）
  const question = cuaMode && cua.phase !== 'off' ? cua.view.question : undefined;
  const cuaCanType = cuaMode && !question && cua.phase === 'listening';
  const sendText = cuaMode ? cua.sendText : (text: string) => useInteractionSessionStore.getState().sendText(text);
  const canType = cuaMode ? cuaCanType : view.active && textChannel && !inputPaused;
  const mic = <MicPicker onSelect={cua.selectMic} disabled={view.heldByMain || view.status === 'connecting'} />;
  const captionStyle = { top: 8 + orbSize, ['--orb-shift' as string]: `${hShift}px`, fontSize: 13 * cfg.uiScale / 100 };

  return (
    <div
      className="pet-root"
      style={{ ['--accent' as string]: accent }}
      data-reduce-motion={reduceMotion}
      data-flipped={flipped}
      data-h-flipped={hFlipped}
      data-pet-status={view.status}
      data-renderer={orbMode ? 'orb' : 'live2d'}
      data-nova={nova}
    >
      <div className="pet-overlay" style={{ zoom: cfg.uiScale / 100 }}>
        {!nova && <div className="pet-chips">
          {mic}
          {!orbMode && <StatusChip status={view.status} label={chipLabel} accent={accent} />}
          {!orbMode && <TaskBadge count={liveDelegations.length} accent={accent} />}
        </div>}
        {!orbMode && notice !== null && <NoticeBar text={notice.text} tone={notice.tone} {...(notice.dismiss !== undefined ? { onDismiss: notice.dismiss } : {})} />}
        {!orbMode && !cuaMode && <Bubble bubble={userBubble} onClose={() => setHidden((current) => ({ ...current, user: markOf(bubbles.user) }))} />}
        {!orbMode && !cuaMode && <Bubble bubble={assistantBubble} onClose={() => setHidden((current) => ({ ...current, assistant: markOf(bubbles.assistant) }))} />}
        {!orbMode && cuaMode && !question && <CuaFeed view={cua.view} />}
        {question && <CuaQuestionCard key={question.id} question={question} answer={sendCuaAnswer} />}
        {/* 卡片放在流式气泡之后（紧贴底部操作行）：气泡增长只向上推，卡片与按钮位置固定、好点 */}
        {endChoice !== null && (
          <EndChoiceCard
            summaries={liveDelegations.map((item) => item.summary)}
            {...(endChoice.hint !== undefined ? { hint: endChoice.hint } : {})}
            busy={endBusy}
            onKeep={() => void chooseEnd('keep')}
            onStop={() => void chooseEnd('stop')}
            onCancel={() => setEndChoice(null)}
          />
        )}
        {prompt !== undefined && <PromptMiniCard prompt={prompt} total={promptQueue.length} onRespond={respondPrompt} onExpire={expirePrompt} />}
        {!orbMode && !cuaMode && (
          <div className="pet-actions">
            {view.active && <EndButton onEnd={() => requestEnd()} />}
            {view.active && <MicButton muted={muted} disabled={inputPaused} onToggle={() => useInteractionSessionStore.getState().setMuted(!muted)} />}
            {view.active && textChannel && <TextInput disabled={inputPaused} onSend={(text) => useInteractionSessionStore.getState().sendText(text)} />}
          </div>
        )}
        {!orbMode && cuaMode && (
          <div className="pet-actions">
            {view.active && <EndButton onEnd={() => cua.stop()} />}
            {cuaCanType && <TextInput onSend={cua.sendText} />}
          </div>
        )}
      </div>
      <div
        ref={orbMode ? undefined : stageShiftRef}
        className="pet-stage"
        style={{ height: petHeight, transform: !orbMode && hShift ? `translateX(${hShift}px)` : undefined }}
      >
        {orbMode ? (
          <>
            <div className="orb-shift" ref={stageShiftRef} style={{ transform: hShift ? `translateX(${hShift}px)` : undefined }}>
              <OrbCanvas
                nova={nova}
                asking={!!(question || prompt || endChoice || (cuaMode && cua.view.ask && !cua.view.done))}
                readInput={cuaMode ? cua.readInput : readSessionMicLevel}
                shell={shell}
                pointer={pointer}
                status={view.status}
                muted={!cuaMode && muted}
                heldByMain={view.heldByMain}
                size={orbSize}
                reduceMotion={reduceMotion}
                followMouse={cfg.followMouse}
                followRange={cfg.followRange}
                flipped={flipped}
                onFlipChange={setFlipped}
                hFlipped={hFlipped}
                onHFlipChange={setHFlipped}
                getHShift={getHShift}
                onHShift={onHShift}
                showHitArea={SHOW_HIT_AREA}
                onTap={handleTap}
              />
            </div>
            <div className={nova ? 'nova-tools' : 'orb-subtitle'} style={captionStyle}
              data-quiet={view.status === 'idle' && !notice && !orbActivity && chipLabel === view.label}>
              {nova && mic}
              <div className={nova ? 'orb-subtitle' : undefined}>
                <OrbMessageFrame
                  text={orbText}
                  activity={orbActivity}
                  error={notice?.tone === 'error'}
                  onDismiss={notice?.dismiss}
                  onSend={canType ? sendText : undefined}
                />
              </div>
            </div>
          </>
        ) : activeRole !== null ? (
          <PetCanvas
            key={petStageKey(activeRole)}
            shell={shell}
            pointer={pointer}
            role={activeRole}
            status={view.status}
            micLevel={micLevel}
            animationStrength={cfg.animationStrength}
            reduceMotion={reduceMotion}
            followMouse={cfg.followMouse}
            followRange={cfg.followRange}
            flipped={flipped}
            onFlipChange={setFlipped}
            hFlipped={hFlipped}
            onHFlipChange={setHFlipped}
            getHShift={getHShift}
            onHShift={onHShift}
            showHitArea={SHOW_HIT_AREA}
            onTap={handleTap}
            wakeSignal={wakeSignal}
            onLoadError={setRoleError}
          />
        ) : null}
      </div>
      {browserMenu !== null && <BrowserMenu menu={browserMenu} onPick={(id) => shell.pickBrowserMenu(id)} onClose={closeBrowserMenu} />}
      {SHOW_HIT_AREA && <InteractiveDebugLayer />}
    </div>
  );
}
