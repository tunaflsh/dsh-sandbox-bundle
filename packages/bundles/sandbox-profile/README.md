# @morlay/sandbox-profile

[![NPM Version](https://img.shields.io/npm/v/%2540morlay%252Fsandbox-profile)](https://www.npmjs.com/package/@morlay/sandbox-profile)
[![NPM Downloads](https://img.shields.io/npm/dw/%40morlay%2Fsandbox-profile)](https://www.npmjs.com/package/@morlay/sandbox-profile)
[![NPM Downloads (18 months)](https://img.shields.io/npm/d18m/%2540morlay%252Fsandbox-profile)](https://www.npmjs.com/package/@morlay/sandbox-profile)

可配置沙箱与审批的运行时策略面：禁官方 `sandbox` / `fs-sandbox` 两行、插入替换行；替换行同时接管模型看到的运行时
快照（`sandbox:policy` / `approval:policy`）。本 bundle **只装配行，不写 `access` / `ipc` 的默认值**——规则由部署侧
在 profile patch 里按 id 配置，schema 默认是空规则；`ipc` 未配置时用能力包的六组默认。

| 装什么                          | 数据从哪来                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------- |
| 禁官方两行 + 插 `sandbox-local` | [`@morlay/dsh-sandbox-local/rows`](../../sandbox/dsh-sandbox-local/src/rows.ts) |

基础面（`@morlay/dsh-client-ui-primitives`）随用到它的 client 行内联，本包不插这一行。

规则配置示例、`rw` / `r-` / `--` 的语义与两条运行时快照的接管在[能力包的 README](../../sandbox/dsh-sandbox-local/README.md)。

**插件页不挂长文**：`locale/*.json` 的 `meta.detail` 指向空文件 [`docs/detail.md`](./docs/detail.md)，所以 bundle 详情页的"详细介绍"区是空的；本 README 仍是包门面。
