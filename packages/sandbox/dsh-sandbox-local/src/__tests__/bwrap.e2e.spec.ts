import { execFile } from "node:child_process";
import { mkdir, readlink, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { Context } from "@deepseek-ai/cordis";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keepCallerPidNamespace } from "../dialects.ts";
import * as plugin from "../index.ts";

const execFileAsync = promisify(execFile);

async function capture(
  command: string,
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { encoding: "utf8" });
    return { status: 0, stdout, stderr };
  } catch (error: unknown) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      status: typeof failure.code === "number" ? failure.code : null,
      stdout: typeof failure.stdout === "string" ? failure.stdout : "",
      stderr: typeof failure.stderr === "string" ? failure.stderr : "",
    };
  }
}

// bwrap needs a user namespace; skip where it cannot create one.
async function bwrapUsable(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const probe = await capture("bwrap", [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--unshare-pid",
    "--proc",
    "/proc",
    "--die-with-parent",
    "--",
    "true",
  ]);
  return probe.status === 0;
}

const usable = await bwrapUsable();
const root = join(process.cwd(), ".tmp", "sandbox-local-bwrap-deny-e2e");
const workspace = join(root, "ws");
const secretDir = join(root, "secret-dir");
const secretFile = join(root, "secret.txt");
const readonlyFile = join(workspace, "readonly.txt");
const socketPath = join(root, "agent.sock");

async function mount(config: Record<string, unknown>): Promise<Context> {
  const ctx = new Context();
  ctx.provide("sandboxPolicy", {
    defaultMode: "workspace-write",
    workspaceRoot: workspace,
    resolve: (): SandboxExecutionPolicy => ({ mode: "workspace-write", workspaceRoot: workspace }),
    overrideOf: () => undefined,
  } as never);
  await ctx.plugin(plugin, { cwd: workspace, ...config });
  return ctx;
}

async function run(
  ctx: Context,
  command: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const confined = await ctx.sandbox.confine(["bash", "-c", command], {
    mode: "workspace-write",
    workspaceRoot: workspace,
  });
  const [program, ...args] = confined.argv;
  return capture(program as string, args);
}

async function runOk(ctx: Context, command: string): Promise<string> {
  const result = await run(ctx, command);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe.skipIf(!usable)("真实 bwrap 下的 -- 拒绝", () => {
  const contexts: Context[] = [];
  let server: Server | undefined;

  beforeAll(async () => {
    await rm(root, { recursive: true, force: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(secretDir, { recursive: true });
    await writeFile(join(secretDir, "secret"), "TOKEN=1\n");
    await writeFile(secretFile, "TOKEN=1\n");
    await writeFile(readonlyFile, "hello\n");
    server = createServer();
    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(socketPath, resolve);
    });
  });

  afterAll(async () => {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  it("-- 目录为空 tmpfs，文件与 socket 绑到 /dev/null", async () => {
    const ctx = await mount({
      access: [`-- ${secretDir}`, `-- ${secretFile}`, `-- ${socketPath}`],
    });
    contexts.push(ctx);

    expect(await runOk(ctx, `ls -A ${JSON.stringify(secretDir)} | wc -l`)).toBe("0");
    expect(
      await runOk(ctx, `test -f ${JSON.stringify(secretFile)} && echo visible || echo masked`),
    ).toBe("masked");
    expect(await runOk(ctx, `stat -c %F ${JSON.stringify(secretFile)}`)).toBe(
      "character special file",
    );
    expect(
      await runOk(ctx, `test -S ${JSON.stringify(socketPath)} && echo visible || echo masked`),
    ).toBe("masked");
    expect(await runOk(ctx, `stat -c %F ${JSON.stringify(socketPath)}`)).toBe(
      "character special file",
    );
  });

  it("r- 仍只阻止写入", async () => {
    const ctx = await mount({ access: [`r- ${readonlyFile}`] });
    contexts.push(ctx);

    expect(await runOk(ctx, `cat ${JSON.stringify(readonlyFile)}`)).toBe("hello");
    expect(
      await runOk(
        ctx,
        `echo x > ${JSON.stringify(readonlyFile)} 2>/dev/null && echo write-ok || echo write-denied`,
      ),
    ).toBe("write-denied");
  });

  it("不配置 -- 时目录内容仍然可见", async () => {
    const ctx = await mount({});
    contexts.push(ctx);

    expect(await runOk(ctx, `cat ${JSON.stringify(join(secretDir, "secret"))}`)).toBe("TOKEN=1");
  });
});

describe.skipIf(!usable)("保留调用方 PID namespace", () => {
  const PROFILE = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--unshare-pid",
    "--proc",
    "/proc",
    "--die-with-parent",
    "--",
    "readlink",
    "/proc/self/ns/pid",
  ];

  it("去掉 --unshare-pid 后 bwrap 与调用方共享 PID namespace", async () => {
    const [program, ...args] = keepCallerPidNamespace(["bwrap", ...PROFILE]);
    const result = await capture(program as string, args);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(await readlink("/proc/self/ns/pid"));
  });

  it("默认（保留 --unshare-pid）是新的私有 PID namespace", async () => {
    const result = await capture("bwrap", PROFILE);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).not.toBe(await readlink("/proc/self/ns/pid"));
  });
});
