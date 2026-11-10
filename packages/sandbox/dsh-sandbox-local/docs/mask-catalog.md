# 本地掩蔽清单：能掩什么、该掩什么、为什么

状态：当前 `main` 的 `access --` 机制。
范围：Unix domain socket 与文件系统路径。TCP、抽象 socket、网络命名空间不在本文范围。

## 先分清三件事

`access` 的 `--` 不是“让路径消失”，而是按平台能表达的方式阻断访问：

| 层 | `-- <path>` 的效果 |
| --- | --- |
| `ctx.fs`（read / write / edit / list 工具） | 读、写都拒绝 |
| bwrap（Linux 子进程） | 目录 → 空只读 tmpfs；socket / 普通文件 → `--ro-bind /dev/null` |
| Seatbelt（macOS 子进程） | 拒绝文件读、写；不创建挂载 |
| Landlock / Windows ACL | 无法表达子路径拒绝 |

因此：

- bwrap 下的目录掩蔽只隐藏**内容**，目录本身仍在；socket 掩蔽让新的 `connect()` 失败，但不会收回已经打开的连接。
- `r-` 是只读，不是掩蔽；`rw` 是追加可写根。
- bwrap 不展开 glob；`-- mise.*.toml` / `-- **/*.pem` 这类规则只由 `ctx.fs` / Seatbelt 执行。
- 规则只对配置之后启动的进程生效；环境变量里的路径仍然存在（例如 `SSH_AUTH_SOCK` 仍指向被掩掉的 socket）。

## 应当掩蔽（高价值、低误伤）

| 目标 | 建议命令（示意） | 安全理由 | 代价 / 边界 |
| --- | --- | --- | --- |
| GnuPG agent 目录 | `-- <runtime>/gnupg` | 目录里是 agent / keybox / dirmngr 的授权通道；能连上就能用已解锁的密钥 | 新 agent 不共享旧缓存，可能要求口令；`S.gpg-agent*`、`S.keyboxd`、`S.scdaemon`、`S.dirmngr` 都在此目录 |
| GnuPG 遗留 socket | `-- $GNUPGHOME/S.gpg-agent` 等 | `$GNUPGHOME` 不在 runtime 目录时仍可能暴露 agent | 需逐个列；bwrap 不认 glob |
| SSH agent | `-- $SSH_AUTH_SOCK` | agent 是签名授权，不是普通文件 | 只挡新连接；SSH `ProxyCommand` / agent forwarding 不在范围 |
| Docker socket | `-- /var/run/docker.sock`、`-- /run/docker.sock` | 能连上通常等价于宿主 root 级控制 | rootless / 自定义 `DOCKER_HOST` 需补绝对路径 |
| Podman socket | `-- /run/podman/podman.sock`、`-- /var/run/podman/podman.sock` | 容器/镜像控制面 | rootless 常在 `<runtime>/podman/podman.sock`，需补 |
| containerd socket | `-- /run/containerd/containerd.sock` | 容器运行时控制面 | 自定义 socket 需补 |
| libvirt socket | `-- /run/libvirt/libvirt-sock` | 虚拟机控制面 | 自定义 URI/socket 需补 |
| CUPS Unix socket | `-- /run/cups/cups.sock` | 本机打印控制面 | 只挡域套接字；`localhost:631` 是 TCP，仍可达 |

`<runtime>` = `$XDG_RUNTIME_DIR`（绝对路径）或兜底 `/run/user/<uid>`。`{{ env.NAME }}` 未设置时该条规则是 no-op。

## 可选，取决于你要断开什么

| 目标 | 建议 | 安全理由 | 风险 |
| --- | --- | --- | --- |
| 会话总线 `<runtime>/bus` | `-- <runtime>/bus` | Secret Service、portal、通知、用户服务都可能经此总线；挡住它可切断一批授权面 | 会打断桌面集成、portal、通知、部分剪贴板/文件选择器；按需开启 |
| 系统总线 `/run/dbus/system_bus_socket` | 仅在明确需要时 | 系统服务控制面 | 会打断 NetworkManager、UPower、logind 等大量无关服务；不要默认掩 |
| 特定凭据目录 | `-- $HOME/.ssh`、`-- $HOME/.aws`、`-- $HOME/.kube`、`-- $HOME/.docker`、`-- $HOME/.config/gh`、`-- $HOME/.netrc` | 明文 token / 私钥 / 云配置可被直接读取 | 掩目录会让依赖这些配置的工具失效；只掩真正不需要的目录 |
| 单文件凭据 | `-- $HOME/.netrc` 等 | 最小范围地隐藏明文凭据 | 必须逐个列；bwrap 下是 `/dev/null`，读取变成空内容而非 `EACCES` |

## 不建议整片掩蔽

| 目标 | 为什么不要 |
| --- | --- |
| 整个 `$XDG_RUNTIME_DIR` | 会同时打断 Wayland、PipeWire、D-Bus、通知、剪贴板等正常通道；按 socket/子目录精确掩 |
| 整个 `$HOME` | 会打断 shell 配置、缓存、工具链、git/ssh 配置；这正是“临时 wrapper”容易造成困惑的原因 |
| `/tmp` | 会破坏临时文件、编译、测试；`/tmp` 本身是上游可写根 |
| `/proc`、`/dev` | 不是本地套接字凭据面；掩掉会破坏进程与设备的基本可用性 |
| 系统总线的“顺手全部” | 见上，误伤远大于收益 |

## 不能靠 `--` 解决的问题

- TCP 端口（例如 CUPS `localhost:631`、数据库、模型服务）——需要网络命名空间或端口过滤，`--unshare-net` 会切断全部网络。
- 抽象 Unix socket——没有文件系统路径可挂。
- SSH `ProxyCommand` / agent forwarding / 已建立连接——掩蔽只影响之后的新连接。
- 环境变量、已打开的文件描述符、进程内存中的凭据。
- bwrap 下的 glob 规则——只对字面路径生成挂载；需要 glob 时用 `ctx.fs` / Seatbelt，或显式列出匹配项。
- Windows ACL / Landlock 的子路径拒绝——它们无法表达；只有 `ctx.fs` 侧部分覆盖。

## 按平台

| 平台 | 目录 | socket / 文件 | 备注 |
| --- | --- | --- | --- |
| Linux + bwrap | `--tmpfs` + `--remount-ro` | `--ro-bind /dev/null` | 唯一能做挂载级掩蔽的 runner；需要 bwrap 0.13+ 的 `--remount-ro` |
| macOS Seatbelt | 拒绝读/写 | 拒绝读/写 | 没有按执行挂载；socket 的实际 `connect()` 行为应以本机 e2e 为准 |
| Linux Landlock | 无子路径拒绝 | 无 | allow-list 只能加，不能减 |
| Windows ACL | 无 | 无 | runner 没有承载额外 grant/deny 的入口 |
| `ctx.fs`（所有平台） | 拒绝读/写 | 拒绝读/写 | 只覆盖工具文件操作，不覆盖 bash 子进程 |

## 一个最小配置示例

```yaml
- id: sandbox-local
  config:
    access: |
      -- {{ env.XDG_RUNTIME_DIR }}/gnupg
      -- {{ env.XDG_RUNTIME_DIR }}/bus
      -- {{ env.SSH_AUTH_SOCK }}
      -- /var/run/docker.sock
      -- /run/containerd/containerd.sock
```

不要把 `session-bus` / 系统总线当成默认项；它们属于“明确要断开桌面或系统服务”时才加的规则。`{{ env.SSH_AUTH_SOCK }}` 未设置时该行是 no-op。

## 为什么不做自动发现

`/run/user/<uid>` 里同时有 Wayland、PipeWire、D-Bus、通知、剪贴板等正常通道。扫描目录自动掩蔽会随机打断桌面；清单必须显式、可审计、可回滚。

## 验证

- 目录：`ls -A <dir>` 为空；读取原文件失败。
- socket：`test -S <path>` 失败或 `stat -c %F` 显示 character special file；新建 `connect()` 失败。
- `r-`：读取仍成功、写入失败。
- 真实 bwrap：`bwrap.e2e.spec.ts`；无用户命名空间时整组跳过，不能算验收证据。
