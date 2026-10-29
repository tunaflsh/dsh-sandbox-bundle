// 本包在配置页上的字段文案（命名空间 `settings.sandbox-local`）。

export const zh = {
  access: "额外可写根与拒绝项",
  accessHint:
    "一行一条：`rw <路径>` 追加可写根，`r- <路径>` 只读，`-- <路径>` 拒绝；支持环境变量模板与 glob（`rw` 项必须是具体路径）。改完当场生效。",
  ipc: "本地 IPC 端点",
  ipcHint: "命名组或绝对路径；目录用 tmpfs，其余绑 `/dev/null`；仅 bwrap 生效。",
} as const;

export const en: Record<keyof typeof zh, string> = {
  access: "Extra writable roots and refusals",
  accessHint:
    "One entry per line: `rw <path>` grants a writable root, `r- <path>` makes it read-only, `-- <path>` denies it; env templates and globs work (`rw` entries must name a concrete path). Edits apply immediately.",
  ipc: "Local IPC endpoints",
  ipcHint:
    "A named group or an absolute path; directories use tmpfs, other targets bind `/dev/null`; bwrap only.",
};

export type SandboxFieldLocaleKey = keyof typeof zh;
