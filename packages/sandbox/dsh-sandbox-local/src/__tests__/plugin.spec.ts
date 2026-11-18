import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { FsTarget } from "@deepseek-ai/dsh-fs";
import type { SandboxExecutionPolicy, SandboxPolicy } from "@deepseek-ai/dsh-sandbox";
import { SessionId } from "@deepseek-ai/dsh-session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as plugin from "../index.ts";
import type { ConfigurableSandboxProvider } from "../sandbox.ts";

const contexts: Context[] = [];
let root: string;
let workspace: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-local-spec-")));
  workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  await rm(root, { recursive: true, force: true });
});

interface FakeLineage {
  readonly origin: "subagent";
  readonly parentSession: string;
}

async function mount(
  config: Record<string, unknown> = {},
  presetOf: Record<string, string> = {},
  lineage: Record<string, FakeLineage> = {},
): Promise<Context> {
  const ctx = new Context();
  contexts.push(ctx);
  ctx.provide("sandboxPolicy", {
    defaultMode: "workspace-write",
    workspaceRoot: workspace,
    resolve: (): SandboxExecutionPolicy => ({ mode: "workspace-write", workspaceRoot: workspace }),
    overrideOf: () => undefined,
  } as never);
  // 权限预设是可选服务：替身只实现本包读的两件——按 id 找会话、按会话取当前预设。
  // 子代理的会话头带上 `origin` / `parentSession`，继承按它走。
  const live = new Map(
    Object.entries(presetOf).map(([id, preset]) => {
      const link = lineage[id];
      return [
        id,
        {
          id: SessionId(id),
          preset,
          header: {
            ...(link === undefined ? {} : { origin: link.origin }),
            ...(link === undefined ? {} : { parentSession: SessionId(link.parentSession) }),
          },
        },
      ];
    }),
  );
  ctx.provide("sessions", { get: (id: SessionId) => live.get(id) } as never);
  ctx.provide("permissionPresets", {
    current: (session: { id: SessionId }) => live.get(session.id)?.preset ?? "custom",
  } as never);
  await ctx.plugin(plugin, { cwd: workspace, ...config });
  return ctx;
}

describe("沙箱插件装配", () => {
  it("替换 ctx.sandbox 与 ctx.fs，并保留 sandboxMode 能力事实", async () => {
    const ctx = await mount();
    expect(typeof ctx.sandbox.confine).toBe("function");
    expect(ctx.fs.sandboxMode).toBe("workspace-write");
  });
});

describe("deny 规则", () => {
  it("命中时在内容读取入口拒绝（resolve 不再做会话无关的裁决），未命中的目标照常读写", async () => {
    const ctx = await mount({ access: ["-- mise.*.toml", "-- secrets"] });
    await writeFile(join(workspace, "mise.local.toml"), "TOKEN=1");
    await writeFile(join(workspace, "notes.md"), "hi");
    await mkdir(join(workspace, "secrets"));
    await writeFile(join(workspace, "secrets", "token"), "s");

    // 解析入口拿不到会话，只做路径解析；拒绝落在真正读内容的那一步。
    const denied = await ctx.fs.resolve("mise.local.toml", { cwd: workspace });
    await expect(ctx.fs.readText(denied)).rejects.toMatchObject({
      code: "FS_SANDBOX_DENIED",
    });
    const deniedSecret = await ctx.fs.resolve("secrets/token", { cwd: workspace });
    await expect(ctx.fs.readText(deniedSecret)).rejects.toMatchObject({
      code: "FS_SANDBOX_DENIED",
    });

    const notes = await ctx.fs.resolve("notes.md", { cwd: workspace });
    expect(await ctx.fs.readText(notes)).toBe("hi");
  });

  it("access 是稳定引用：页面改完下一次判定就用新规则（不重挂这一行）", async () => {
    await writeFile(join(workspace, "notes.md"), "hi");
    const ctx = new Context();
    contexts.push(ctx);
    ctx.provide("sandboxPolicy", {
      defaultMode: "workspace-write",
      workspaceRoot: workspace,
      resolve: (): SandboxExecutionPolicy => ({
        mode: "workspace-write",
        workspaceRoot: workspace,
      }),
      overrideOf: () => undefined,
    } as never);
    let entries: readonly string[] = ["-- notes.md"];
    // schema 解析后的形状：每个字段都是 volatile 引用（页面读的那个）。
    const volatile = <T>(value: T): { get: () => T } => ({ get: () => value });
    plugin.apply(ctx, {
      access: { get: () => entries },
      presets: volatile({}),
      hostPid: volatile(false),
      cwd: volatile(workspace),
      runnerCommand: volatile([]),
      runnerFailureSignatures: volatile([]),
      probeTimeoutMs: volatile(5_000),
      diffBasisMaxBytes: volatile(10 * 1024 * 1024),
    } as never);

    const denied = await ctx.fs.resolve("notes.md", { cwd: workspace });
    await expect(ctx.fs.readText(denied)).rejects.toMatchObject({
      code: "FS_SANDBOX_DENIED",
    });

    entries = [];

    const allowed = await ctx.fs.resolve("notes.md", { cwd: workspace });
    expect(await ctx.fs.readText(allowed)).toBe("hi");
  });

  it("规则里的相对路径相对会话工作区解析，不跟着目标路径的 cwd 走", async () => {
    const ctx = await mount({ access: ["-- notes.md"] });
    const sub = join(workspace, "sub");
    await mkdir(sub, { recursive: true });
    await writeFile(join(workspace, "notes.md"), "root");
    await writeFile(join(sub, "notes.md"), "sub");

    // 会话工作区根下的 notes.md 被拒（读内容那一步）。
    const denied = await ctx.fs.resolve("notes.md", { cwd: workspace });
    await expect(ctx.fs.readText(denied)).rejects.toMatchObject({
      code: "FS_SANDBOX_DENIED",
    });
    // 子目录里的同名文件不在规则范围内：`cwd` 只是目标路径的解析基准，不是规则基准
    // （读写两侧同一个基准，读被拒的文件才不会在写路径上被放行）。
    const nested = await ctx.fs.resolve("notes.md", { cwd: sub });
    expect(await ctx.fs.readText(nested)).toBe("sub");
  });

  it("命中时写入也被拒（调用方绕过 resolve 直接给 target 也一样）", async () => {
    const ctx = await mount({ access: ["-- mise.*.toml"] });
    const target = {
      targetKey: join(workspace, "mise.local.toml"),
      displayPath: "mise.local.toml",
    } as FsTarget;
    await expect(ctx.fs.writeText(target, "x")).rejects.toMatchObject({
      code: "FS_SANDBOX_DENIED",
    });
    expect(await readFile(join(workspace, "mise.local.toml"), "utf8").catch(() => "absent")).toBe(
      "absent",
    );
  });

  it("r- 命中时读放行、写入被拒", async () => {
    await writeFile(join(workspace, "mise.local.toml"), "TOKEN=1");
    const ctx = await mount({ access: ["r- mise.local.toml"] });

    const target = await ctx.fs.resolve("mise.local.toml", { cwd: workspace });
    expect(await ctx.fs.readText(target)).toBe("TOKEN=1");
    await expect(ctx.fs.writeText(target, "x")).rejects.toMatchObject({
      code: "FS_SANDBOX_DENIED",
    });
  });

  it("即使策略是 danger-full-access，deny 仍然拒绝", async () => {
    const ctx = await mount({ access: ["-- mise.local.toml"] });
    const target = {
      targetKey: join(workspace, "mise.local.toml"),
      displayPath: "mise.local.toml",
    } as FsTarget;
    await expect(
      ctx.fs.writeText(target, "x", undefined, undefined, {
        mode: "danger-full-access",
        workspaceRoot: workspace,
      }),
    ).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });
  });
});

describe("进程沙箱侧规则", () => {
  it("Seatbelt 方言下把 allowWrite / deny 追加到 profile 末尾", async () => {
    const ctx = await mount({ access: ["rw /cache", "-- mise.*.toml"] });
    const provider = ctx.sandbox as ConfigurableSandboxProvider;
    provider.internals = { chain: ["seatbelt"], seatbeltExec: "/usr/bin/sandbox-exec" };
    const confined = await provider.confine(["bash", "-c", "echo hi"], {
      mode: "workspace-write",
      workspaceRoot: workspace,
    });
    const profile = confined.argv[2] as string;
    expect(confined.argv[0]).toBe("/usr/bin/sandbox-exec");
    expect(profile).toContain('(allow file-write* (subpath "/cache"))');
    expect(profile).toContain(
      `(deny file-read* file-write* (regex #"^${workspace}/mise\\.[^/]*\\.toml$"))`,
    );
  });

  it("read-only 模式不追加 allowWrite，但保留 deny", async () => {
    const ctx = await mount({ access: ["rw /cache", "-- mise.local.toml"] });
    const provider = ctx.sandbox as ConfigurableSandboxProvider;
    provider.internals = { chain: ["seatbelt"], seatbeltExec: "/usr/bin/sandbox-exec" };
    const profile = (
      await provider.confine(["bash", "-c", "echo hi"], {
        mode: "read-only",
        workspaceRoot: workspace,
      })
    ).argv[2] as string;
    expect(profile).not.toContain("/cache");
    expect(profile).toContain(
      `(deny file-read* file-write* (subpath "${workspace}/mise.local.toml"))`,
    );
  });

  it("空规则时与官方结果逐字一致", async () => {
    const ctx = await mount();
    const provider = ctx.sandbox as ConfigurableSandboxProvider;
    provider.internals = { chain: ["seatbelt"], seatbeltExec: "/usr/bin/sandbox-exec" };
    const profile = (
      await provider.confine(["bash", "-c", "echo hi"], {
        mode: "workspace-write",
        workspaceRoot: workspace,
      })
    ).argv[2] as string;
    expect(profile).not.toContain("(deny file-read*");
    expect(profile).not.toContain('(allow file-write* (subpath "/cache"))');
  });
});

describe("按权限预设的配置", () => {
  const policyOf = (sessionId: string): SandboxPolicy => ({
    mode: "workspace-write",
    workspaceRoot: workspace,
    sessionId: SessionId(sessionId),
  });

  it("hostPid：只有声明它的预设共享调用方 PID namespace", async () => {
    const ctx = await mount(
      { presets: { host: { hostPid: true }, isolated: {} } },
      { "s-host": "host", "s-isolated": "isolated" },
    );
    const provider = ctx.sandbox as ConfigurableSandboxProvider;
    provider.internals = { chain: ["bwrap"] };

    const host = await provider.confine(["bash", "-c", "echo --unshare-pid"], policyOf("s-host"));
    expect(host.argv).not.toContain("--unshare-pid");
    expect(host.argv).toContain("--proc");
    // 分隔符之后的命令参数不参与改写（即使文本里也有这个旗标）。
    expect(host.argv.slice(host.argv.indexOf("--") + 1)).toEqual([
      "bash",
      "-c",
      "echo --unshare-pid",
    ]);

    const isolated = await provider.confine(["bash", "-c", "echo hi"], policyOf("s-isolated"));
    expect(isolated.argv).toContain("--unshare-pid");

    const agentless = await provider.confine(["bash", "-c", "echo hi"], {
      mode: "workspace-write",
      workspaceRoot: workspace,
    });
    expect(agentless.argv).toContain("--unshare-pid");
  });

  it("hostPid：顶层默认 + 预设覆盖（false 收紧回私有）", async () => {
    const ctx = await mount(
      { hostPid: true, presets: { isolated: { hostPid: false } } },
      { "s-default": "custom", "s-isolated": "isolated" },
    );
    const provider = ctx.sandbox as ConfigurableSandboxProvider;
    provider.internals = { chain: ["bwrap"] };

    const fallback = await provider.confine(["bash", "-c", "echo hi"], policyOf("s-default"));
    expect(fallback.argv).not.toContain("--unshare-pid");

    const tightened = await provider.confine(["bash", "-c", "echo hi"], policyOf("s-isolated"));
    expect(tightened.argv).toContain("--unshare-pid");

    const agentless = await provider.confine(["bash", "-c", "echo hi"], {
      mode: "workspace-write",
      workspaceRoot: workspace,
    });
    expect(agentless.argv).not.toContain("--unshare-pid");
  });

  it("写入口取会话当前 preset 的规则：gpu 的 rw 与 locked 的 -- 互不串台", async () => {
    const extra = join(root, "extra");
    await mkdir(extra, { recursive: true });
    const ctx = await mount(
      {
        presets: {
          gpu: { access: [`rw ${extra}`] },
          locked: { access: [`-- ${extra}`] },
        },
      },
      { "s-gpu": "gpu", "s-locked": "locked" },
    );
    const target = (name: string) =>
      ({ targetKey: join(extra, name), displayPath: join(extra, name) }) as FsTarget;

    await expect(
      ctx.fs.writeText(target("a.txt"), "ok", undefined, undefined, policyOf("s-gpu")),
    ).resolves.toBeDefined();
    await expect(
      ctx.fs.writeText(target("b.txt"), "no", undefined, undefined, policyOf("s-locked")),
    ).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });
  });

  it("预设用同路径的 rw 覆盖基线 --：writeText 放行，其它预设照旧拒，读入口仍拒", async () => {
    const granted = join(root, "granted");
    await mkdir(granted, { recursive: true });
    await writeFile(join(granted, "secret.txt"), "s");
    const ctx = await mount(
      { access: [`-- ${granted}`], presets: { vault: { access: [`rw ${granted}`] } } },
      { "s-vault": "vault", "s-other": "other" },
    );
    const target = (name: string) =>
      ({ targetKey: join(granted, name), displayPath: join(granted, name) }) as FsTarget;

    // 真实 write 工具先 resolve 再 writeText：解析入口不再裁决，写入口按会话预设判定。
    const viaResolve = await ctx.fs.resolve(join(granted, "a.txt"));
    await expect(
      ctx.fs.writeText(viaResolve, "ok", undefined, undefined, policyOf("s-vault")),
    ).resolves.toBeDefined();
    await expect(
      ctx.fs.writeText(target("b.txt"), "no", undefined, undefined, policyOf("s-other")),
    ).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });

    // 读入口没有会话：基线拒绝仍在并集里——覆盖只对有会话的入口生效。
    const read = await ctx.fs.resolve(join(granted, "secret.txt"));
    await expect(ctx.fs.readText(read)).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });
  });

  it("进程沙箱按会话预设覆盖基线：同路径的基线 -- 不再进 argv", async () => {
    const ctx = await mount(
      { access: ["-- /datasets"], presets: { gpu: { access: ["rw /datasets"] } } },
      { "s-gpu": "gpu" },
    );
    const provider = ctx.sandbox as ConfigurableSandboxProvider;
    provider.internals = { chain: ["seatbelt"], seatbeltExec: "/usr/bin/sandbox-exec" };

    const gpu = await provider.confine(["bash", "-c", "echo hi"], policyOf("s-gpu"));
    expect(gpu.argv[2]).toContain('(allow file-write* (subpath "/datasets"))');
    expect(gpu.argv[2]).not.toContain('(deny file-read* file-write* (subpath "/datasets"))');

    const other = await provider.confine(["bash", "-c", "echo hi"], policyOf("s-other"));
    expect(other.argv[2]).toContain('(deny file-read* file-write* (subpath "/datasets"))');
  });

  it("子代理继承父会话的预设：父的覆盖对子生效，没有 lineage 的会话照旧", async () => {
    const cache = join(root, "inherited-cache");
    await mkdir(cache, { recursive: true });
    const ctx = await mount(
      { access: [`-- ${cache}`], presets: { gpu: { access: [`rw ${cache}`] } } },
      { "s-parent": "gpu", "s-child": "custom", "s-other": "custom" },
      { "s-child": { origin: "subagent", parentSession: "s-parent" } },
    );
    const target = (name: string) =>
      ({ targetKey: join(cache, name), displayPath: join(cache, name) }) as FsTarget;

    await expect(
      ctx.fs.writeText(target("a.txt"), "ok", undefined, undefined, policyOf("s-child")),
    ).resolves.toBeDefined();
    await expect(
      ctx.fs.writeText(target("b.txt"), "no", undefined, undefined, policyOf("s-other")),
    ).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });
  });

  it("父预设的收紧也继承：子代理不能绕过父的 -- 拒绝", async () => {
    const privateDir = join(workspace, "private");
    await mkdir(privateDir, { recursive: true });
    const ctx = await mount(
      { presets: { locked: { access: ["-- private"] } } },
      { "s-parent": "locked", "s-child": "custom", "s-other": "custom" },
      { "s-child": { origin: "subagent", parentSession: "s-parent" } },
    );
    const target = (name: string) =>
      ({ targetKey: join(privateDir, name), displayPath: join(privateDir, name) }) as FsTarget;

    await expect(
      ctx.fs.writeText(target("a.txt"), "no", undefined, undefined, policyOf("s-child")),
    ).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });
    await expect(
      ctx.fs.writeText(target("b.txt"), "ok", undefined, undefined, policyOf("s-other")),
    ).resolves.toBeDefined();
  });

  it("读入口没有会话：预设附加的 -- 取并集，任一预设拒读就拒读", async () => {
    await writeFile(join(workspace, "notes.md"), "hi");
    await writeFile(join(workspace, "open.md"), "ok");
    const ctx = await mount({
      presets: { locked: { access: ["-- notes.md"] } },
    });

    // 基线没有这条拒绝：读入口照常解析，内容读取被预设附加的规则拒。
    const denied = await ctx.fs.resolve("notes.md", { cwd: workspace });
    await expect(ctx.fs.readText(denied)).rejects.toMatchObject({ code: "FS_SANDBOX_DENIED" });

    const open = await ctx.fs.resolve("open.md", { cwd: workspace });
    expect(await ctx.fs.readText(open)).toBe("ok");
  });

  it("进程沙箱按会话当前 preset 取规则", async () => {
    const ctx = await mount({ presets: { gpu: { access: ["rw /datasets"] } } }, { "s-gpu": "gpu" });
    const provider = ctx.sandbox as ConfigurableSandboxProvider;
    provider.internals = { chain: ["seatbelt"], seatbeltExec: "/usr/bin/sandbox-exec" };

    const gpu = await provider.confine(["bash", "-c", "echo hi"], policyOf("s-gpu"));
    expect(gpu.argv[2]).toContain('(allow file-write* (subpath "/datasets"))');

    const other = await provider.confine(["bash", "-c", "echo hi"], policyOf("s-other"));
    expect(other.argv[2]).not.toContain("/datasets");
  });

  it("permission-presets 缺席（headless）时只吃部署基线，不因此失效", async () => {
    await writeFile(join(workspace, "notes.md"), "hi");
    const ctx = new Context();
    contexts.push(ctx);
    ctx.provide("sandboxPolicy", {
      defaultMode: "workspace-write",
      workspaceRoot: workspace,
      resolve: (): SandboxExecutionPolicy => ({
        mode: "workspace-write",
        workspaceRoot: workspace,
      }),
      overrideOf: () => undefined,
    } as never);
    await ctx.plugin(plugin, {
      cwd: workspace,
      access: ["-- notes.md"],
      presets: { gpu: { access: ["rw /datasets"] } },
    });

    const target = await ctx.fs.resolve("notes.md", { cwd: workspace });
    await expect(ctx.fs.readText(target)).rejects.toMatchObject({
      code: "FS_SANDBOX_DENIED",
    });
  });
});

describe("降级告警", () => {
  it("非 macOS 上的 r- / -- 规则：文案说明降级，不把能力布尔当解释打印", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const ctx = new Context();
    contexts.push(ctx);
    ctx.provide("sandboxPolicy", {
      defaultMode: "workspace-write",
      workspaceRoot: workspace,
      resolve: (): SandboxExecutionPolicy => ({
        mode: "workspace-write",
        workspaceRoot: workspace,
      }),
      overrideOf: () => undefined,
    } as never);
    const warn = vi.spyOn(ctx.logger, "warn").mockImplementation(() => undefined);
    await ctx.plugin(plugin, { cwd: workspace, access: ["-- secrets", "r- notes.md"] });
    platform.mockRestore();

    const text = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(text).toContain("cannot be fully enforced");
    expect(text).toContain('"--" degrades to write-only');
    expect(text).not.toMatch(/\b(true|false)\b/u);
  });
});
