import { describe, expect, it, vi } from 'vitest';
import { parseRoleIndex, validateManifest, type RolePackageInfo } from '../src/pet/roles';
import type { PetStageContract, PetStageHost } from '../src/pet/live2d/stage-contract';
import { createStageRegistry, petStageKey, petStageRegistry } from '../src/pet/live2d/stage-registry';

const custom = { id: 'sample', name: 'Sample', version: '1', renderer: 'custom', custom: { adapter: 'fixture', model: 'rig/role.json' } } as const;
const cubism = { id: 'cube', name: 'Cube', version: '1', live2d: { model: 'cube.model3.json' } };
const orb = { id: 'orb', name: 'Orb', version: '1', renderer: 'orb' };
const mockStage = (): PetStageContract => ({
  init: vi.fn(), resize: vi.fn(), loadRole: vi.fn(async () => undefined),
  setStatus: vi.fn(), setMicLevel: vi.fn(), setAnimationStrength: vi.fn(), setReduceMotion: vi.fn(),
  setLookAt: vi.fn(), clearLookAt: vi.fn(), modelBounds: () => null, hitRect: () => null, maskExtent: () => null,
  hitTest: () => false, drawMaskDebug: () => false, playTap: vi.fn(), destroy: vi.fn(),
});

describe('本地显式注册的桌宠渲染器', () => {
  it('只选择注册 id，角色清单不能传任意脚本 / URL / 路径穿越', () => {
    expect(validateManifest(custom)).toBeNull();
    for (const adapter of ['https://example.com/a.js', '../local', 'a/b', 'file:script', '__proto__']) {
      expect(validateManifest({ ...custom, custom: { ...custom.custom, adapter } })).not.toBeNull();
    }
    for (const model of ['https://example.com/rig.json', '../rig.json', '/rig.json', 'a/%2e%2e/rig.json', 'a\\rig.json', 'stage.js', 'rig.json?x=1']) {
      expect(validateManifest({ ...custom, custom: { ...custom.custom, model } })).not.toBeNull();
    }
    expect(validateManifest({ ...custom, custom: null })).not.toBeNull();
  });

  it('默认无自定义运行时；未注册角色不会出现在选择器/默认项；原 Orb、Cubism 仍可用', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(petStageRegistry.hasCustom('fixture')).toBe(false);
      expect(parseRoleIndex({ roles: [{ ...custom, default: true }, cubism, orb] }).map(r => r.id)).toEqual(['cube', 'orb']);
      expect(parseRoleIndex({ roles: [custom, cubism, orb] }, id => id === 'fixture').map(r => r.id)).toEqual(['sample', 'cube', 'orb']);
    } finally { warn.mockRestore(); }
  });

  it('已注册 factory 接收同一个 host 播放电平；不会加载 Cubism；拒绝未注册 id', async () => {
    const stage = mockStage();
    const host = { getPlaybackLevel: () => 0.42 };
    const factory = vi.fn(async (_host: PetStageHost) => stage);
    const loadCubism = vi.fn(async () => mockStage());
    const registry = createStageRegistry(new Map([['fixture', factory]]), loadCubism);
    const roles = parseRoleIndex({ roles: [custom, cubism] }, registry.hasCustom);
    const role = roles[0]!;
    expect(await registry.create(role, host)).toBe(stage);
    expect(factory).toHaveBeenCalledWith(host);
    expect(factory.mock.calls[0]?.[0]).toEqual(host);
    expect(loadCubism).not.toHaveBeenCalled();
    await expect(registry.create({ ...role, custom: { ...role.custom!, adapter: 'missing' } }, host)).rejects.toThrow('未注册');
    await registry.create(roles[1]!, host);
    expect(loadCubism).toHaveBeenCalledWith(host);
  });

  it('仅同一后端复用 canvas；Cubism 与不同适配器之间重建', () => {
    const info = (raw: typeof custom | typeof cubism) => ({ ...raw, baseUrl: '/pet/role-packages/' + raw.id }) as RolePackageInfo;
    const role = info(custom);
    expect(petStageKey(role)).toBe(petStageKey({ ...role, id: 'another' }));
    expect(petStageKey(role)).not.toBe(petStageKey(info(cubism)));
    expect(petStageKey(role)).not.toBe(petStageKey({ ...role, custom: { ...role.custom!, adapter: 'other' } }));
    expect(petStageKey(info(cubism))).toBe(petStageKey({ ...info(cubism), id: 'other-cubism' }));
  });
});
