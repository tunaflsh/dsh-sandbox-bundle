# 如何验证（bwrap / Seatbelt e2e 门控）

通用规则（证据矩阵、失败处理、发布纪律）见根[如何验证](../../../../../.agents/standards/how-to-verify.md)；
这里只写本包的环境门控与落点。

## 常规落点（`src/__tests__/`）

- `rules.spec.ts` / `dialects.spec.ts` / `plugin.spec.ts`：规则解析与命中优先级、平台方言的 argv / SBPL 生成、
  插件装配——纯 node，任何平台可跑。
- `presets.spec.ts`：两层规则（顶层 `access` 基线 + `presets.<名>.access`，同名 rule key 覆盖、其余继承）、
  会话当前预设的读取与子代理沿 `parentSession` 的继承（缺席 / 未就绪 / 父不在时回落基线或自身）、读入口的
  拒绝并集、编译缓存跟着 volatile 值走。
- `config-surface.spec.ts` / `field-wording.spec.ts`：七个字段的 schema 形状（`access` 与 `presets` 可改、其余
  `.volatile().disabled()`）与字段文案。
- `policy.spec.ts`：两条运行时文本的接管（真 agent + 真 `systemPrompt.assemble`：**第一次**装配就是中文、两次一致；
  `approval:policy` 按有效策略选段；agentless 保持官方那条）。
- 装配行（禁官方 `sandbox` / `fs-sandbox` + 插本包行）的守卫在采用方的
  `packages/bundles/sandbox-profile/src/__tests__/patch.spec.ts`。

## Seatbelt e2e 门控（本地人工验证）

- `seatbelt.e2e.spec.ts` 只在 **macOS 且 `/usr/bin/sandbox-exec` 探针可用**时执行（`platform !== "darwin"` 或
  探针非零即跳过）。
- **无桌面会话的 Linux 环境恒跳过**——它不是验收证据，属**本地人工验证**：改动沙箱策略、额外可写根或拒绝项后，在本机跑一次
  这条 e2e 并贴输出。

## bwrap e2e 门控

- `bwrap.e2e.spec.ts` 只在 **Linux 且 bwrap 能创建用户命名空间**时执行；探针失败即整组跳过。
- 探针不通过时不是验收证据；改 `--` 掩蔽或 bwrap 参数时，在能跑 bwrap 的 Linux 上跑这条并贴输出。
