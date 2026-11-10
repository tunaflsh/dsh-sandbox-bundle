# @morlay/dsh-sandbox-local

可配置沙箱与审批的**运行时策略面** bundle：替换官方 `ctx.sandbox`（进程沙箱）与 `ctx.fs`（文件系统围栏），在官方
语义之上叠加 `access` 规则与 bwrap 本地 IPC 掩蔽，并接管模型看到的运行时快照（`sandbox:policy` /
`approval:policy`）。

## 用法

`access` 的两种写法等价（数组每项一条，或多行文本每行一条；空行忽略）：

```yaml
- id: sandbox-local
  config:
    access:
      - "rw {{ env.HOME }}/.cache"
      - "r- {{ env.HOME }}/.config"
      - "-- mise.*.toml"
      - "-- **/*.pem"
```

`ipc` 默认掩蔽 gpg、ssh、docker、podman、containerd、libvirt；`[]` 表示不掩蔽。改集合要写完整列表（与 `access`
一样）：

```yaml
- id: sandbox-local
  config:
    ipc:
      - gpg
      - ssh
      - session-bus
      - docker
      - podman
      - containerd
      - libvirt
      # 额外端点：
      # - "{{ env.XDG_RUNTIME_DIR }}/my-agent.sock"
      # - "{{ env.XDG_RUNTIME_DIR }}/my-agent"
```

`gpg` 把 `<runtime>/gnupg` 换成空只读 tmpfs，并掩 `$GNUPGHOME` 下的 `S.gpg-agent*`、`S.keyboxd`、`S.scdaemon`、`S.dirmngr` 遗留 socket；`ssh` 掩
`$SSH_AUTH_SOCK`；`session-bus` 掩 `<runtime>/bus` 与 `DBUS_SESSION_BUS_ADDRESS`；其余组掩固定守护进程 socket。
仅 bwrap 生效，其他 runner 告警。

规则语法、命中优先级、平台表达能力、七个字段，以及两条运行时快照的接管方式见
[设计 可配置沙箱的规则面与平台降级](./.agents/designs/20260929-可配置沙箱的规则面与平台降级.md)；IPC 掩蔽的取舍、
解析顺序与已知边界见[设计 bwrap 下的本地 IPC 掩蔽](./.agents/designs/20261029-bwrap-下的本地-ipc-掩蔽.md)。

## 装配

行数据在本包的 `./rows` 出口（禁官方 `sandbox` / `fs-sandbox` 两行 + 插入本包一行）；采用它的部署 bundle 是
[`@morlay/sandbox-profile`](../../bundles/sandbox-profile/README.md)——它只渲染这份 patch，不写 `access` / `ipc` 的
默认值；规则由部署侧在 profile patch 里按 id 配置（`ipc` 未配置用本包六组默认）。部署侧只需把那个 bundle 列进
`dsh.profile.bundles`。
