// 本包在配置页上的字段文案（命名空间 `settings.sandbox-local`）。

export const zh = {
  access: "额外可写根与拒绝项",
  accessHint:
    "一行一条：`rw <路径>` 追加可写根，`r- <路径>` 只读，`-- <路径>` 拒绝；支持环境变量模板与 glob（`rw` 项必须是具体路径）。改完当场生效。",
  presets: "按权限预设的追加规则",
  presetsHint:
    "键是 `/permission <名>` 里的预设名（例如 `my-custom-preset`）。顶层 `access` 是部署基线、每个预设都吃；这里写的条目只叠加到当前会话选中的那个预设上，只加不减（预设不能放松部署围栏）。",
} as const;

export const en: Record<keyof typeof zh, string> = {
  access: "Extra writable roots and refusals",
  accessHint:
    "One entry per line: `rw <path>` grants a writable root, `r- <path>` makes it read-only, `-- <path>` denies it; env templates and globs work (`rw` entries must name a concrete path). Edits apply immediately.",
  presets: "Additional rules per permission preset",
  presetsHint:
    "Keyed by the `/permission <name>` preset name (for example `my-custom-preset`). The top-level `access` is the deployment baseline every preset eats; entries here are added only while a session is on that preset and are additive (a preset cannot relax the deployment fence).",
};

export type SandboxFieldLocaleKey = keyof typeof zh;
