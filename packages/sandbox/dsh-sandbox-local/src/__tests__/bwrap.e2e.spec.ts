import { execFile } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { Context } from "@deepseek-ai/cordis";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

const root = join(process.cwd(), ".tmp", "sandbox-local-bwrap-e2e");
const workspace = join(root, "ws");
const extra = join(root, "extra");
const runtime = join(root, "runtime");
const gnupg = join(runtime, "gnupg");
const gnupghome = join(root, "gnupghome");
const sshSocket = join(runtime, "ssh-agent.socket");
const sshSocketLink = join(runtime, "ssh-agent.link");
const gnupgLink = join(runtime, "gnupg.link");

const ENV_KEYS = ["XDG_RUNTIME_DIR", "SSH_AUTH_SOCK", "GNUPGHOME", "HOME"] as const;
const savedEnv = Object.fromEntries(
  ENV_KEYS.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
) as Partial<Record<(typeof ENV_KEYS)[number], string>>;

type RunMode = "read-only" | "workspace-write";

let server: Server | undefined;

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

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
  mode: RunMode = "workspace-write",
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const confined = await ctx.sandbox.confine(["bash", "-c", command], {
    mode,
    workspaceRoot: workspace,
  });
  const [program, ...args] = confined.argv;
  return capture(program as string, args);
}

async function runOk(
  ctx: Context,
  command: string,
  mode: RunMode = "workspace-write",
): Promise<string> {
  const result = await run(ctx, command, mode);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe.skipIf(!usable)("真实 bwrap", () => {
  const contexts: Context[] = [];

  beforeAll(async () => {
    await rm(root, { recursive: true, force: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(extra, { recursive: true });
    await mkdir(gnupg, { recursive: true });
    await mkdir(gnupghome, { recursive: true });
    await writeFile(join(extra, "file"), "host\n");
    await writeFile(join(workspace, "concrete.txt"), "secret\n");
    await writeFile(join(gnupg, "secret"), "TOKEN=1\n");
    server = createServer();
    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(sshSocket, resolve);
    });
    await symlink(sshSocket, sshSocketLink);
    await symlink(gnupg, gnupgLink);
    process.env.XDG_RUNTIME_DIR = runtime;
    process.env.SSH_AUTH_SOCK = sshSocket;
    process.env.GNUPGHOME = gnupghome;
    process.env.HOME = root;
  });

  afterAll(async () => {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    restoreEnv();
    await rm(root, { recursive: true, force: true });
  });

  describe("本地 IPC 掩蔽", () => {
    it("gpg 目录为空只读 tmpfs，ssh 套接字被 /dev/null 取代", async () => {
      const ctx = await mount({ ipc: ["gpg", "ssh"] });
      contexts.push(ctx);

      const output = await runOk(
        ctx,
        [
          `test -S ${JSON.stringify(sshSocket)} && echo ssh-visible || echo ssh-masked`,
          `test -e ${JSON.stringify(join(gnupg, "secret"))} && echo secret-visible || echo secret-hidden`,
          `test -S ${JSON.stringify(sshSocket)} || stat -c %F ${JSON.stringify(sshSocket)}`,
          `ls -A ${JSON.stringify(gnupg)} | wc -l`,
          `echo x > ${JSON.stringify(join(gnupg, "fresh"))} 2>/dev/null && echo write-ok || echo write-denied`,
        ].join("; "),
        "read-only",
      );
      expect(output.split("\n")).toEqual([
        "ssh-masked",
        "secret-hidden",
        "character special file",
        "0",
        "write-denied",
      ]);
    });

    it("不配置 ipc 时同一批端点仍然可见", async () => {
      const ctx = await mount({ ipc: [] });
      contexts.push(ctx);

      const output = await runOk(
        ctx,
        [
          `test -S ${JSON.stringify(sshSocket)} && echo ssh-visible || echo ssh-masked`,
          `test -e ${JSON.stringify(join(gnupg, "secret"))} && echo secret-visible || echo secret-hidden`,
        ].join("; "),
        "read-only",
      );
      expect(output.split("\n")).toEqual(["ssh-visible", "secret-visible"]);
    });

    it("符号链接的 socket 与目录先解析到目标再挂载", async () => {
      const ctx = await mount({ ipc: [sshSocketLink, gnupgLink] });
      contexts.push(ctx);

      const output = await runOk(
        ctx,
        [
          `test -S ${JSON.stringify(sshSocketLink)} && echo ssh-visible || echo ssh-masked`,
          `test -e ${JSON.stringify(join(gnupg, "secret"))} && echo secret-visible || echo secret-hidden`,
          `stat -Lc %F ${JSON.stringify(sshSocketLink)}`,
        ].join("; "),
        "read-only",
      );
      expect(output.split("\n")).toEqual(["ssh-masked", "secret-hidden", "character special file"]);
    });

    it("自定义路径也能掩掉任意套接字", async () => {
      const ctx = await mount({ ipc: [sshSocket] });
      contexts.push(ctx);

      expect(
        await runOk(
          ctx,
          `test -S ${JSON.stringify(sshSocket)} && echo visible || echo masked`,
          "read-only",
        ),
      ).toBe("masked");
    });
  });

  describe("access 追加参数顺序", () => {
    it("--bind-try 在 base profile 之后：额外可写根真的可写", async () => {
      const withoutRule = await mount({});
      const withRule = await mount({ access: [`rw ${extra}`] });
      contexts.push(withoutRule, withRule);

      const before = await run(withoutRule, `echo x > ${join(extra, "new")}`);
      expect(before.status).not.toBe(0);
      expect(before.stderr).toMatch(/Read-only file system/u);

      const after = await run(
        withRule,
        `echo x > ${join(extra, "new")} && cat ${join(extra, "file")}`,
      );
      expect(after.status, after.stderr).toBe(0);
      expect(after.stdout.trim()).toBe("host");
      expect(await readFile(join(extra, "new"), "utf8")).toBe("x\n");
    });

    it("--ro-bind-try 覆盖 base 的可写 bind：-- 具体路径退化为只读", async () => {
      const ctx = await mount({ access: [`-- ${join(workspace, "concrete.txt")}`] });
      contexts.push(ctx);

      const read = await run(ctx, `cat ${join(workspace, "concrete.txt")}`);
      expect(read.status, read.stderr).toBe(0);
      expect(read.stdout.trim()).toBe("secret");

      const write = await run(ctx, `echo x > ${join(workspace, "concrete.txt")}`);
      expect(write.status).not.toBe(0);
      expect(write.stderr).toMatch(/Read-only file system/u);
    });

    it("-try 缺路径只跳过该挂载，不让整个 profile 失败", async () => {
      const ctx = await mount({
        access: [`rw ${join(root, "missing-dir")}`, `r- ${join(root, "missing-file")}`],
      });
      contexts.push(ctx);

      const result = await run(ctx, "echo ok");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("ok");
    });
  });
});
