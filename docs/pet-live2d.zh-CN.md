# Live2D：自备桌宠角色

[English](pet-live2d.md) · 简体中文 · [开发文档](index.zh-CN.md)

内置的 Nova 和 Orb 不需要 Live2D。请按各自许可取得 Cubism Core for Web 和角色素材。应用不包含运行时或官方角色，详见[第三方声明](../THIRD-PARTY.md)。以下路径相对于 `apps/admin-web/public/pet/`。

1. **运行时**：将 Web 版脚本放在 `vendor/live2dcubismcore.min.js`。
2. **素材**：把模型、纹理、动作等文件放入 `role-packages/my-character/live2d/`，保留模型引用的相对路径。
3. **清单**：将以下内容保存为 `role-packages/my-character/manifest.json`，并将同一对象加入 [index.json](../apps/admin-web/public/pet/role-packages/index.json) 的 `roles` 数组。文件名与实际模型保持一致。

```json
{
  "id": "my-character",
  "name": "My Character",
  "version": "1.0.0",
  "renderer": "live2d",
  "live2d": { "model": "live2d/my-character.model3.json", "scale": 1 }
}
```

打开 `/pet` 预览，在菜单中切换角色。找不到角色时，检查[清单校验逻辑](../apps/admin-web/src/pet/roles.ts)。打包前核对运行时和素材的再分发许可。另见[桌宠窗口](desktop-pet.zh-CN.md)。

## 可选自定义渲染器（源码构建集成）

桌宠画布宿主与渲染器之间使用
`apps/admin-web/src/pet/live2d/stage-contract.ts` 的接口。宿主仍负责原有会话状态、
鼠标/拖拽/点按路由，并提供会话拥有者的当前播放电平。适配器可直接复用这些信号，
无需另开麦克风、语音连接或 Agent。Cubism 与 Orb 路径保持不变。

若要在本地构建中启用自定义渲染器，实现 `PetStageContract`，在
`stage-registry.ts` 中显式 import 并注册受信任的 factory（默认注册表为空），例如：

```ts
['example', async (host) => (await import('./example-stage')).createStage(host)]
```

对应角色清单仅包含数据：

```json
{
  "id": "example",
  "name": "Example",
  "version": "1.0.0",
  "renderer": "custom",
  "custom": { "adapter": "example", "model": "rig.json" }
}
```

未注册的 adapter id 会被跳过，不能成为默认角色。角色包中的路径不能用于 import
模块，上传角色包也不能安装渲染器。已注册的适配器是受信任的应用代码，需要自行
校验资源；不要向角色素材开放脚本执行、网络或桌面权限。切换不同 canvas 后端时
宿主重建画布，适配器须销毁资源、使尚未结束的加载无效。接口不包含第三方运行时、
模型或新许可；分发时须分别核对适配器、运行时和角色素材的授权。
