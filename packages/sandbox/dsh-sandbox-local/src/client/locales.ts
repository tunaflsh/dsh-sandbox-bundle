// 本包在配置页上的字段文案（命名空间 `settings.sandbox-local`）。

export const zh = {
  access: "额外可写根与拒绝项",
  accessHint:
    "一行一条：`rw <路径>` 追加可写根，`r- <路径>` 只读，`-- <路径>` 拒绝；支持环境变量模板与 glob（`rw` 项必须是具体路径）。改完当场生效。",
  presets: "按权限预设的规则",
  presetsHint:
    "键是 `/permission <名>` 里的预设名（例如 `my-custom-preset`）。顶层 `access` 是部署基线；这里同一个路径/模式的条目会覆盖基线里的同名条目（可放开也可收紧），其余基线照旧继承。子代理继承父会话的预设。",
} as const;

export const en: Record<keyof typeof zh, string> = {
  access: "Extra writable roots and refusals",
  accessHint:
    "One entry per line: `rw <path>` grants a writable root, `r- <path>` makes it read-only, `-- <path>` denies it; env templates and globs work (`rw` entries must name a concrete path). Edits apply immediately.",
  presets: "Rules per permission preset",
  presetsHint:
    "Keyed by the `/permission <name>` preset name (for example `my-custom-preset`). The top-level `access` is the deployment baseline; an entry here with the same path/pattern overrides the baseline entry (loosen or tighten), and the rest stays inherited. Subagents inherit the parent session's preset.",
};

export type SandboxFieldLocaleKey = keyof typeof zh;
