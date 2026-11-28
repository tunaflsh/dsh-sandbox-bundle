import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    rows: "src/rows.ts",
    client: "src/client/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  external: [/^@deepseek-ai\//, /^@morlay\//, /^node:/],
});
