# Live2D: add your own desktop pet

English · [简体中文](pet-live2d.zh-CN.md) · [Developer guide](index.md)

The built-in Nova and Orb work without Live2D. Obtain Cubism Core for Web and character assets under their respective licenses. The runtime and official characters are not bundled. See [third-party notices](../THIRD-PARTY.md). Paths below are relative to `apps/admin-web/public/pet/`.

1. **Runtime:** place Cubism Core for Web at `vendor/live2dcubismcore.min.js`.
2. **Assets:** put the model, textures, motions and other files in `role-packages/my-character/live2d/`. Keep the relative paths referenced by the model.
3. **Manifest:** save the following as `role-packages/my-character/manifest.json`. Add the same object to the `roles` array in [index.json](../apps/admin-web/public/pet/role-packages/index.json). Use the actual model filename.

```json
{
  "id": "my-character",
  "name": "My Character",
  "version": "1.0.0",
  "renderer": "live2d",
  "live2d": { "model": "live2d/my-character.model3.json", "scale": 1 }
}
```

Open `/pet` and select the character from the menu. Check [manifest validation](../apps/admin-web/src/pet/roles.ts) if it is missing. Verify redistribution rights for the runtime and assets before packaging. See [desktop pet windows](desktop-pet.md).

## Optional custom stage (source-build integration)

The desktop pet's canvas host is renderer-independent at
`apps/admin-web/src/pet/live2d/stage-contract.ts`. It owns the existing
session status, pointer/drag/tap routing and exposes the current session owner's
playback level. An adapter can reuse those signals without opening another
microphone, voice connection or agent. Cubism and Orb stay unchanged.

For an opt-in local build, implement `PetStageContract` and register a trusted
factory by explicit source import in `stage-registry.ts` (the registry is empty
by default). For example:

```ts
['example', async (host) => (await import('./example-stage')).createStage(host)]
```

A matching role index entry is data, not executable code:

```json
{
  "id": "example",
  "name": "Example",
  "version": "1.0.0",
  "renderer": "custom",
  "custom": { "adapter": "example", "model": "rig.json" }
}
```

Unknown adapter IDs are skipped, including as default roles. The registry never
imports a module path supplied by a role package; a role ZIP or manifest cannot
install a renderer. A registered adapter is trusted application code and must
validate its own assets/resources. Do not grant arbitrary role assets script
execution, network or desktop privileges. When switching between canvas
backends, the host creates a new canvas; an adapter must dispose resources and
invalidate outstanding asset loads. No third-party runtime, model, or new license
is bundled by this interface; distributors must review the adapter/runtime and
character asset licenses separately.
