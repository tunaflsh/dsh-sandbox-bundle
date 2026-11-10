import { defineConfig } from "tsdown";
import { cordisPlugin } from "@local/tsdown-plugin-cordis";
import { bundlePatch, renderPatch, type PatchBundleOptions } from "@local/devkit/patch";
import { sandboxRows } from "@morlay/dsh-sandbox-local/rows";

const ROWS: readonly unknown[] = [
  // 基础面（`@morlay/dsh-client-ui-primitives`）随用到它的 client 行内联，不再单独插行。
  // 只装配行；`access` / `ipc` 的值由部署侧的 profile patch 按 id 配置，本 bundle 不写默认值。
  ...sandboxRows(),
];

// patch 真源：生成物是包根那份 `cordis.patch.yml`，build 时由插件重写。
export const patch: PatchBundleOptions = {
  from: import.meta.url,
  rows: () => ROWS,
};

// 渲染生成物文本（测试拿它与入库那份比对）。
export const render = (): Promise<string> => renderPatch(patch);

export default defineConfig({
  plugins: [cordisPlugin(), bundlePatch(patch)],
});
