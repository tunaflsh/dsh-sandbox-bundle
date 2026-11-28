// 按权限预设的配置：顶层 `access` 是**部署基线**（每个预设都吃的底子），`presets.<name>.access` 是这个预设
// 自己的规则。**同一条路径/模式（rule key）被预设重新声明时，基线条目被替换**——所以预设可以放开基线拒绝，
// 也可以收紧基线授权；没被预设提到的基线条目照旧继承。读入口没有会话（上游 `ctx.fs.resolve` 不带 session），
// 所以那段仍取所有来源的拒绝并集，覆盖只对有会话的入口生效。

import { SessionId } from "@deepseek-ai/dsh-session";
import { describe, expect, it } from "vitest";
import { AccessCatalog, currentPresetOf, RuleRuntime, sessionRuleSourceOf } from "../presets.ts";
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

  it("不同路径的条目叠加在基线之后，三类都收", () => {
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
      devices: [],
    });
  });

  it("设备条目也按 rule key 合并：基线 + 预设追加", () => {
    const catalog = catalogOf({
      access: ["dev /dev/dri"],
      presets: { gpu: { access: ["dev /dev/nvidia0"] } },
    });
    expect(catalog.sourceFor("gpu").devices).toEqual(["/dev/dri", "/dev/nvidia0"]);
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

describe("AccessCatalog：预设覆盖基线（同 rule key）", () => {
  it("基线 `--` 可以被预设的 `rw` 放开（同一条路径），别的预设仍拒", () => {
    const catalog = catalogOf({
      access: ["-- /secrets"],
      presets: { vault: { access: ["rw /secrets"] } },
    });
    expect(catalog.sourceFor("vault")).toEqual({
      allowWrite: ["/secrets"],
      readOnly: [],
      deny: [],
      devices: [],
    });
    expect(catalog.sourceFor("other").deny).toEqual(["/secrets"]);
  });

  it("基线 `r-` 可以被预设的 `rw` 放开", () => {
    const catalog = catalogOf({
      access: ["r- /config"],
      presets: { admin: { access: ["rw /config"] } },
    });
    expect(catalog.sourceFor("admin")).toEqual({
      allowWrite: ["/config"],
      readOnly: [],
      deny: [],
      devices: [],
    });
  });

  it("预设也可以收紧基线授权（`rw` → `--`）", () => {
    const catalog = catalogOf({
      access: ["rw /cache"],
      presets: { locked: { access: ["-- /cache"] } },
    });
    expect(catalog.sourceFor("locked")).toEqual({
      allowWrite: [],
      readOnly: [],
      deny: ["/cache"],
      devices: [],
    });
    expect(catalog.sourceFor("open").allowWrite).toEqual(["/cache"]);
  });

  it("覆盖按 rule key：尾斜杠、重复斜杠与环境变量展开后相等即命中", () => {
    const catalog = catalogOf(
      {
        access: ["-- {{ env.SECRETS }}/", "-- /dup//dir"],
        presets: { vault: { access: ["rw /vault", "rw /dup/dir"] } },
      },
      { SECRETS: "/vault" },
    );
    const source = catalog.sourceFor("vault");
    expect(source.deny).toEqual([]);
    expect(source.allowWrite).toEqual(["/vault", "/dup/dir"]);
  });

  it("没被预设提到的基线条目照旧继承", () => {
    const catalog = catalogOf({
      access: ["-- /secrets", "-- **/*.pem", "rw /tmp"],
      presets: { vault: { access: ["rw /secrets"] } },
    });
    expect(catalog.sourceFor("vault").deny).toEqual(["**/*.pem"]);
    expect(catalog.sourceFor("vault").allowWrite).toEqual(["/tmp", "/secrets"]);
  });

  it("glob 基线拒绝不能被具体 `rw` 放开（`rw` 必须是具体路径）", () => {
    const catalog = catalogOf({
      access: ["-- **/*.pem"],
      presets: { vault: { access: ["rw /certs/key.pem"] } },
    });
    expect(catalog.sourceFor("vault").deny).toEqual(["**/*.pem"]);
    expect(catalog.sourceFor("vault").allowWrite).toEqual(["/certs/key.pem"]);
  });

  it("读入口仍取并集：被预设放开的基线拒绝照样拒读（没有会话可判）", () => {
    const catalog = catalogOf({
      access: ["-- /secrets"],
      presets: { vault: { access: ["rw /secrets"] } },
    });
    expect(catalog.readSource().deny).toEqual(["/secrets"]);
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
      devices: [],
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
    expect(sourceOf({ id: "s-locked", header: {} } as never).deny).toEqual(["base", "secrets"]);
    expect(sourceOf({ id: "s-open", header: {} } as never).deny).toEqual(["base"]);
  });

  it("permission-presets 缺席时回落到部署基线", () => {
    const catalog = catalogOf({ access: ["-- base"], presets: {} });
    const sourceOf = sessionRuleSourceOf(contextWith(undefined), catalog);
    expect(sourceOf({ id: "s-any", header: {} } as never).deny).toEqual(["base"]);
  });

  it("服务还没就绪（current 抛错）时回落到部署基线，不让工具调用跟着炸", () => {
    const catalog = catalogOf({ access: ["-- base"], presets: {} });
    const sourceOf = sessionRuleSourceOf(
      contextWith(() => {
        throw new Error("presets are not ready");
      }),
      catalog,
    );
    expect(sourceOf({ id: "s-early", header: {} } as never).deny).toEqual(["base"]);
  });
});

describe("subagent preset inheritance（子代理沿 parentSession 继承）", () => {
  interface Row {
    readonly preset: string;
    readonly origin?: "subagent";
    readonly parentSession?: string;
  }

  function contextWithLineage(rows: Record<string, Row>) {
    const store = new Map(
      Object.entries(rows).map(([id, row]) => [
        id,
        {
          id: SessionId(id),
          preset: row.preset,
          header: {
            ...(row.origin === undefined ? {} : { origin: row.origin }),
            ...(row.parentSession === undefined
              ? {}
              : { parentSession: SessionId(row.parentSession) }),
          },
        },
      ]),
    );
    return {
      get: (name: string) => {
        if (name === "sessions") return { get: (id: SessionId) => store.get(id) };
        if (name === "permissionPresets") {
          return { current: (session: { preset: string }) => session.preset };
        }
        return undefined;
      },
    } as never;
  }

  it("子代理继承父会话的预设", () => {
    const ctx = contextWithLineage({
      parent: { preset: "gpu" },
      child: { preset: "custom", origin: "subagent", parentSession: "parent" },
    });
    expect(currentPresetOf(ctx, SessionId("child"))).toBe("gpu");
  });

  it("链式继承到根（孙代理也拿根会话的预设）", () => {
    const ctx = contextWithLineage({
      root: { preset: "locked" },
      child: { preset: "custom", origin: "subagent", parentSession: "root" },
      grandchild: { preset: "custom", origin: "subagent", parentSession: "child" },
    });
    expect(currentPresetOf(ctx, SessionId("grandchild"))).toBe("locked");
  });

  it("父会话不在 store 里时回落到子会话自己的预设", () => {
    const ctx = contextWithLineage({
      child: { preset: "custom", origin: "subagent", parentSession: "gone" },
    });
    expect(currentPresetOf(ctx, SessionId("child"))).toBe("custom");
  });

  it("普通 fork（origin 不是 subagent）不沿 parentSession 继承", () => {
    const ctx = contextWithLineage({
      source: { preset: "gpu" },
      fork: { preset: "custom", parentSession: "source" },
    });
    expect(currentPresetOf(ctx, SessionId("fork"))).toBe("custom");
  });

  it("环状 lineage 不会无限递归", () => {
    const ctx = contextWithLineage({
      a: { preset: "a-preset", origin: "subagent", parentSession: "b" },
      b: { preset: "b-preset", origin: "subagent", parentSession: "a" },
    });
    expect(currentPresetOf(ctx, SessionId("a"))).toBe("a-preset");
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
