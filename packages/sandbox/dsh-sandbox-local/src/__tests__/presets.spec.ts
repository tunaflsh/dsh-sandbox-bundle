// 按权限预设的配置：顶层 `access` 是**部署基线**（每个预设都吃的下限），`presets.<name>.access` 是这个预设
// **额外**吃的规则（只加不减，预设不能放松部署围栏）。读入口没有会话（上游 `ctx.fs.resolve` 不带 session），
// 所以那段取所有来源的拒绝并集。

import { describe, expect, it } from "vitest";
import { AccessCatalog, RuleRuntime, sessionRuleSourceOf } from "../presets.ts";
import { isDenied, isReadOnly } from "../rules.ts";

const WS = "/ws";

interface Layers {
  readonly access?: string | string[];
  readonly presets?: Record<string, { access?: string | string[] }>;
}

function catalogOf(layers: Layers, env: NodeJS.ProcessEnv = {}): AccessCatalog {
  return new AccessCatalog(() => ({ access: layers.access, presets: layers.presets ?? {} }), env);
}

describe("AccessCatalog：一个预设的生效规则", () => {
  it("没有条目的预设吃部署基线", () => {
    const catalog = catalogOf({ access: ["rw /tmp", "-- mise.*.toml"] });
    const source = catalog.sourceFor("whatever");
    expect(source.allowWrite).toEqual(["/tmp"]);
    expect(source.deny).toEqual(["mise.*.toml"]);
  });

  it("`custom` 与没有会话（undefined）同样吃部署基线", () => {
    const catalog = catalogOf({ access: ["-- mise.*.toml"] });
    expect(catalog.sourceFor("custom").deny).toEqual(["mise.*.toml"]);
    expect(catalog.sourceFor(undefined).deny).toEqual(["mise.*.toml"]);
  });

  it("预设条目是**追加**：基线 + 这个预设自己的规则，四类都收", () => {
    const catalog = catalogOf({
      access: ["rw /tmp", "r- /config", "-- **/*.pem"],
      presets: {
        gpu: { access: ["rw /datasets", "r- /models", "-- /secrets"] },
      },
    });
    expect(catalog.sourceFor("gpu")).toEqual({
      allowWrite: ["/tmp", "/datasets"],
      readOnly: ["/config", "/models"],
      deny: ["**/*.pem", "/secrets"],
    });
  });

  it("同一个路径在两层里都写：按首次出现去重，不改变声明顺序", () => {
    const catalog = catalogOf({
      access: ["-- /secrets", "rw /tmp"],
      presets: { locked: { access: ["-- /secrets", "rw /tmp", "-- **/*.pem"] } },
    });
    expect(catalog.sourceFor("locked").deny).toEqual(["/secrets", "**/*.pem"]);
    expect(catalog.sourceFor("locked").allowWrite).toEqual(["/tmp"]);
  });

  it("预设条目里没写 access（或空数组）就是只吃基线", () => {
    const catalog = catalogOf({
      access: ["-- mise.*.toml"],
      presets: { bare: {}, empty: { access: [] } },
    });
    expect(catalog.sourceFor("bare").deny).toEqual(["mise.*.toml"]);
    expect(catalog.sourceFor("empty").deny).toEqual(["mise.*.toml"]);
  });

  it("环境变量按层各自展开，未设置的那条只让自己那层 no-op", () => {
    const catalog = catalogOf(
      {
        access: ["-- {{ env.SECRET_DIR }}", "-- **/*.pem"],
        presets: { gpu: { access: ["rw {{ env.DATASETS }}", "-- {{ env.SECRET_DIR }}"] } },
      },
      { DATASETS: "/datasets" },
    );
    expect(catalog.sourceFor("gpu").allowWrite).toEqual(["/datasets"]);
    // SECRET_DIR 未设置：两层里这一条都跳过，其余条目照旧。
    expect(catalog.sourceFor("gpu").deny).toEqual(["**/*.pem"]);
  });
});

describe("AccessCatalog：读入口的来源（没有会话）", () => {
  it("拒绝取所有来源的并集：基线 + 每个预设自己的 --，去重保序", () => {
    const catalog = catalogOf({
      access: ["-- mise.*.toml"],
      presets: {
        gpu: { access: ["-- **/*.pem", "-- /secrets"] },
        deploy: { access: ["-- mise.*.toml", "-- /docker.sock"] },
      },
    });
    expect(catalog.readSource().deny).toEqual([
      "mise.*.toml",
      "**/*.pem",
      "/secrets",
      "/docker.sock",
    ]);
  });

  it("读入口不带可写 / 只读规则（它们对读没有意义）", () => {
    const catalog = catalogOf({
      access: ["rw /tmp", "r- /config"],
      presets: { gpu: { access: ["rw /datasets", "-- /secrets"] } },
    });
    expect(catalog.readSource()).toEqual({
      allowWrite: [],
      readOnly: [],
      deny: ["/secrets"],
    });
  });
});

describe("sessionRuleSourceOf：从会话读当前预设", () => {
  // 权限预设服务是可选服务（headless 部署没有它）：替身只实现本包读的 `current(session)`。
  function contextWith(current: ((session: { id: string }) => string) | undefined) {
    return {
      get: (name: string) =>
        name === "permissionPresets" && current !== undefined ? { current } : undefined,
    } as never;
  }

  it("按会话当前 preset 合成规则（基线 + 这个预设的附加）", () => {
    const catalog = catalogOf({
      access: ["-- base"],
      presets: { locked: { access: ["-- secrets"] } },
    });
    const sourceOf = sessionRuleSourceOf(
      contextWith((session) => (session.id === "s-locked" ? "locked" : "custom")),
      catalog,
    );
    expect(sourceOf({ id: "s-locked" } as never).deny).toEqual(["base", "secrets"]);
    expect(sourceOf({ id: "s-open" } as never).deny).toEqual(["base"]);
  });

  it("permission-presets 缺席时回落到部署基线", () => {
    const catalog = catalogOf({ access: ["-- base"], presets: {} });
    const sourceOf = sessionRuleSourceOf(contextWith(undefined), catalog);
    expect(sourceOf({ id: "s-any" } as never).deny).toEqual(["base"]);
  });

  it("服务还没就绪（current 抛错）时回落到部署基线，不让工具调用跟着炸", () => {
    const catalog = catalogOf({ access: ["-- base"], presets: {} });
    const sourceOf = sessionRuleSourceOf(
      contextWith(() => {
        throw new Error("presets are not ready");
      }),
      catalog,
    );
    expect(sourceOf({ id: "s-early" } as never).deny).toEqual(["base"]);
  });
});

describe("RuleRuntime：编译缓存跟着 volatile 值走", () => {
  it("规则按会话预设编译，命中 deny / read-only", () => {
    const catalog = catalogOf({
      access: [],
      presets: { locked: { access: ["-- /secrets", "r- /config"] } },
    });
    const runtime = new RuleRuntime(catalog);
    const rules = runtime.rulesFor(WS, "locked");
    expect(isDenied(rules, "/secrets/a")).toBe(true);
    expect(isReadOnly(rules, "/config/a")).toBe(true);
    expect(isDenied(runtime.rulesFor(WS, undefined), "/secrets/a")).toBe(false);
  });

  it("同一份规则读两次走缓存；配置改了（volatile 新值）立刻按新规则编译", () => {
    let layers: Layers = { access: [], presets: { locked: { access: ["-- /secrets"] } } };
    const runtime = new RuleRuntime(new AccessCatalog(() => ({ access: layers.access, presets: layers.presets ?? {} }), {}));
    expect(isDenied(runtime.rulesFor(WS, "locked"), "/secrets/a")).toBe(true);

    layers = { access: [], presets: { locked: { access: ["-- /secrets"] } } };
    // 同样内容：命中缓存也无所谓，判定一致。
    expect(isDenied(runtime.rulesFor(WS, "locked"), "/secrets/a")).toBe(true);

    layers = { access: [], presets: { locked: { access: [] } } };
    expect(isDenied(runtime.rulesFor(WS, "locked"), "/secrets/a")).toBe(false);
  });

  it("读入口按来源并集编译：任一预设的 -- 都命中", () => {
    const runtime = new RuleRuntime(
      catalogOf({ access: [], presets: { locked: { access: ["-- /secrets"] } } }),
    );
    expect(isDenied(runtime.readRulesFor(WS), "/secrets/a")).toBe(true);
  });
});
