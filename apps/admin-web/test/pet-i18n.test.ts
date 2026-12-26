/**
 * 桌宠文案的多语言（issue #10-4）：英文界面下状态条 / 圆球召唤语 / 浏览器右键菜单出英文；
 * 中文缺省（不传 words）与 zh-CN 基准一字不差（status.ts / cua.ts / buildPetMenu 的缺省参数）。
 */
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en';
import { fr } from '../src/i18n/messages/fr';
import { ja } from '../src/i18n/messages/ja';
import { ko } from '../src/i18n/messages/ko';
import { ptBR } from '../src/i18n/messages/pt-BR';
import { ru } from '../src/i18n/messages/ru';
import { zhCN } from '../src/i18n/messages/zh-CN';
import { buildPetMenu, PET_MENU_ID } from '../src/pet/shell';
import { derivePetStatus, errorLabel, HELD_BY_MAIN_LABEL, PET_STATUS_LABEL, type PetStatusInput } from '../src/pet/status';

const CONNECTED: PetStatusInput = {
  connection: 'connected',
  connectionError: null,
  session: { active: true, backendPhase: 'ready' },
  playing: false,
  liveDelegations: 0,
  lane: 'listen',
  muted: false,
  liveElsewhere: false,
};

const IDLE: PetStatusInput = { ...CONNECTED, connection: 'idle', session: null, lane: undefined };

const MENU_ARGS = {
  active: true,
  muted: false,
  speaking: true,
  mainVisible: true,
  pinMode: 'always_on_top' as const,
  scale: 140,
  role: 'hijiki',
  roles: [{ id: 'hijiki', name: '小黑' }],
  mode: 'duplex' as const,
};

describe('桌宠状态机 / 菜单按界面语言出文案', () => {
  it('不传 words（纯函数缺省）＝ zh-CN 基准，一字不差', () => {
    expect(derivePetStatus(IDLE).label).toBe('待机');
    expect(derivePetStatus({ ...CONNECTED, muted: true }).label).toBe('已静音');
    expect(derivePetStatus({ ...IDLE, liveElsewhere: true }).label).toBe('会话进行中（主面板）');
    expect(derivePetStatus({ ...CONNECTED, session: { active: true, backendPhase: 'preparing' } }).label).toBe('模型准备中');
    expect(errorLabel('busy')).toBe('通道被占用');
    const items = buildPetMenu(MENU_ARGS, { native: true });
    expect(items[0]).toMatchObject({ id: PET_MENU_ID.toggleConversation, label: '结束对话' });
  });

  it('英文 words → 英文状态条 / 召唤语 / 菜单', () => {
    const words = en.pet.status;
    expect(derivePetStatus(IDLE, words).label).toBe('Idle');
    expect(derivePetStatus({ ...CONNECTED, muted: true }, words).label).toBe('Muted');
    expect(derivePetStatus({ ...IDLE, liveElsewhere: true }, words).label).toBe('Session in progress (main panel)');
    expect(derivePetStatus({ ...CONNECTED, session: { active: true, backendPhase: 'queued', queuePosition: 3 } }, words).label).toBe('In queue · position 3');
    expect(derivePetStatus({ ...CONNECTED, session: { active: false, error: 'x', errorKind: 'busy' } }, words).label).toBe('Channel busy');
    expect(errorLabel('busy', words)).toBe('Channel busy');
    // 圆球召唤语（PetApp orbLabel 取 pet.orb）
    expect(en.pet.orb.tapToTalk).toBe('Click the orb to start a conversation');
    expect(en.pet.orb.tapToCommand).toBe('Click the orb to give a command');
    // 浏览器退化的页内菜单
    const items = buildPetMenu(MENU_ARGS, { native: true, words: en.pet.menu });
    expect(items[0]).toMatchObject({ id: PET_MENU_ID.toggleConversation, label: 'End Conversation' });
    expect(items[1]).toMatchObject({ id: PET_MENU_ID.interrupt, label: 'Interrupt' });
  });

  it('状态常量取自 zh-CN 基准包（status.ts 的中文缺省不漂移）', () => {
    expect(PET_STATUS_LABEL.idle).toBe(zhCN.pet.status.idle);
    expect(PET_STATUS_LABEL.listening).toBe(zhCN.pet.status.listening);
    expect(HELD_BY_MAIN_LABEL).toBe(zhCN.pet.status.heldByMain);
  });

  it('其余内置语言包也都给了 pet 面（抽验状态条与召唤语非空）', () => {
    for (const pack of [fr, ptBR, ru, ja, ko]) {
      expect(pack.pet.status.idle).not.toBe('');
      expect(pack.pet.orb.tapToTalk).not.toBe('');
      expect(pack.pet.menu.endConversation).not.toBe('');
      expect(pack.pet.cua.idle).not.toBe('');
    }
  });
});
