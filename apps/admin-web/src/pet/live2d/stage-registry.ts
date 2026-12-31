import type { RolePackageInfo } from '../roles';
import type { PetStageContract, PetStageFactory, PetStageHost } from './stage-contract';

/**
 * 本地构建时显式注册可信渲染器。角色清单只能选择这里已经注册的 id，不能指定脚本路径或 URL。
 * 新适配器应由集成者显式 import（可用静态路径动态 import 按需加载），不从角色包执行 JS。
 * 上游默认不注册任何第三方运行时。Orb 继续使用独立画布，Cubism 保持原延迟加载路径。
 */
const customFactories: ReadonlyMap<string, PetStageFactory> = new Map([
  // ['example', async (host) => (await import('./example-stage')).createStage(host)],
]);

export function createStageRegistry(
  factories: ReadonlyMap<string, PetStageFactory>,
  loadCubism: PetStageFactory,
) {
  const registered = new Map(factories);
  return {
    hasCustom(id: string): boolean { return registered.has(id); },
    async create(role: RolePackageInfo | null, host: PetStageHost): Promise<PetStageContract> {
      if (role?.renderer !== 'custom') return loadCubism(host);
      const id = role.custom?.adapter;
      const factory = id === undefined ? undefined : registered.get(id);
      if (factory === undefined) throw new Error('未注册的桌宠渲染器');
      return factory(host);
    },
  };
}

export const petStageRegistry = createStageRegistry(customFactories, async () => {
  const { PetStage } = await import('./stage');
  return new PetStage();
});

/** 不同 canvas 后端必须重建画布；Cubism 原有角色切换留在同一个实例。 */
export function petStageKey(role: RolePackageInfo): string {
  return role.renderer === 'custom' ? 'custom:' + role.custom?.adapter : 'cubism';
}
