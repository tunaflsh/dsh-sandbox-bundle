import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DIALECT_CAPABILITIES,
  dialectOf,
  extendConfinedArgv,
  keepCallerPidNamespace,
} from "../dialects.ts";
import { compileRules, ruleSourceOf } from "../rules.ts";

const WORKSPACE = "/ws";

let root: string;
let deniedFile: string;
let deniedDir: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-dialects-")));
  deniedFile = join(root, "denied.txt");
  deniedDir = join(root, "denied");
  await writeFile(deniedFile, "secret\n");
  await mkdir(deniedDir);
  await writeFile(join(deniedDir, "secret"), "secret\n");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function rules(config: { access?: string[] }) {
  return compileRules(ruleSourceOf(config.access, {}), WORKSPACE);
}

const SEATBELT_ARGV = [
  "/usr/bin/sandbox-exec",
  "-p",
  '(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null")) (allow file-write* (subpath "/ws"))',
  "--",
  "bash",
  "-c",
  "echo hi",
];

const BWRAP_ARGV = [
  "bwrap",
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--tmpfs",
  "/tmp",
  "--bind",
  "/ws",
  "/ws",
  "--",
  "bash",
  "-c",
  "echo hi",
];

const LANDLOCK_ARGV = [
  "/launcher/landlock-run",
  "--ro",
  "/",
  "--rw",
  "/dev/null",
  "--rw",
  "/ws",
  "--",
  "bash",
];

const WINDOWS_ARGV = [
  "node",
  "/runner/index.js",
  "--workspace",
  "/ws",
  "--temp",
  "/tmp/dsh-x",
  "--mode",
  "workspace-write",
  "--",
  "cmd",
];

describe("dialectOf", () => {
  it("按 runner 结构识别四种方言", () => {
    expect(dialectOf(SEATBELT_ARGV)).toBe("seatbelt");
    expect(dialectOf(BWRAP_ARGV)).toBe("bwrap");
    expect(dialectOf(LANDLOCK_ARGV)).toBe("landlock");
    expect(dialectOf(WINDOWS_ARGV)).toBe("windows-acl");
    expect(dialectOf(["/custom/runner", "true"])).toBeUndefined();
  });
});

describe("keepCallerPidNamespace", () => {
  const BWRAP_PIDNS_ARGV = [
    "bwrap",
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
    "bash",
    "-c",
    "echo --unshare-pid",
  ];

  it("bwrap：去掉 runner 段的 --unshare-pid，命令参数里的同名文本原样保留", () => {
    expect(keepCallerPidNamespace(BWRAP_PIDNS_ARGV)).toEqual([
      "bwrap",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--die-with-parent",
      "--",
      "bash",
      "-c",
      "echo --unshare-pid",
    ]);
  });

  it("bwrap：重复的 --unshare-pid 全部去掉", () => {
    const argv = ["bwrap", "--unshare-pid", "--ro-bind", "/", "/", "--unshare-pid", "--", "true"];
    expect(keepCallerPidNamespace(argv)).toEqual(["bwrap", "--ro-bind", "/", "/", "--", "true"]);
  });

  it("非 bwrap 方言原样返回（它们本来就没有私有 PID namespace）", () => {
    expect(keepCallerPidNamespace(SEATBELT_ARGV)).toEqual(SEATBELT_ARGV);
    expect(keepCallerPidNamespace(LANDLOCK_ARGV)).toEqual(LANDLOCK_ARGV);
    expect(keepCallerPidNamespace(["/custom/runner", "--", "true"])).toEqual([
      "/custom/runner",
      "--",
      "true",
    ]);
  });

  it("bwrap 用 --unshare-all 时抛错（否则会静默保留私有 PID namespace）", () => {
    expect(() => keepCallerPidNamespace(["bwrap", "--unshare-all", "--", "true"])).toThrow(
      /--unshare-all/,
    );
  });

  it("bwrap 用 --pidns 时也抛错（那不是调用方的 PID namespace）", () => {
    expect(() => keepCallerPidNamespace(["bwrap", "--pidns", "3", "--", "true"])).toThrow(
      /--pidns/,
    );
  });
});

describe("extendConfinedArgv", () => {
  it("空规则原样返回", async () => {
    const extended = await extendConfinedArgv(SEATBELT_ARGV, rules({}));
    expect(extended).toEqual(SEATBELT_ARGV);
  });

  it("Seatbelt：allow 与 deny 追加到 profile 末尾（后置规则覆盖先置 allow）", async () => {
    const extended = await extendConfinedArgv(
      SEATBELT_ARGV,
      rules({ access: ["rw /cache", "-- mise.*.toml", "-- secrets"] }),
    );
    const profile = extended[2] as string;
    expect(extended.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
    expect(extended.slice(3)).toEqual(SEATBELT_ARGV.slice(3));
    expect(profile).toContain('(allow file-write* (subpath "/cache"))');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/ws/secrets"))');
    expect(profile).toContain('(deny file-read* file-write* (regex #"^/ws/mise\\.[^/]*\\.toml$"))');
  });

  it("bwrap：allow 用 --bind-try；-- 目录用 tmpfs，其他路径绑 /dev/null", async () => {
    const extended = await extendConfinedArgv(
      BWRAP_ARGV,
      rules({ access: ["rw /cache", `-- ${deniedFile}`, `-- ${deniedDir}`] }),
    );
    const separator = extended.indexOf("--");
    const additions = [
      "--bind-try",
      "/cache",
      "/cache",
      "--tmpfs",
      deniedDir,
      "--remount-ro",
      deniedDir,
      "--ro-bind",
      "/dev/null",
      deniedFile,
    ];
    expect(extended).toEqual([
      ...BWRAP_ARGV.slice(0, BWRAP_ARGV.indexOf("--")),
      ...additions,
      ...BWRAP_ARGV.slice(BWRAP_ARGV.indexOf("--")),
    ]);
    expect(separator).toBe(BWRAP_ARGV.indexOf("--") + additions.length);
  });

  it("bwrap：r- 仍是只读挂载，-- 按实际类型掩蔽", async () => {
    const extended = (
      await extendConfinedArgv(BWRAP_ARGV, rules({ access: ["r- /config", `-- ${deniedFile}`] }))
    ).join(" ");
    expect(extended).toContain("--ro-bind-try /config /config");
    expect(extended).toContain(`--ro-bind /dev/null ${deniedFile}`);
    expect(extended).not.toContain(`--ro-bind-try ${deniedFile}`);
  });

  it("bwrap：dev 用 --dev-bind-try", async () => {
    const extended = await extendConfinedArgv(
      BWRAP_ARGV,
      rules({ access: ["dev /dev/dri", "dev /dev/snd"] }),
    );
    const joined = extended.join(" ");
    expect(joined).toContain("--dev-bind-try /dev/dri /dev/dri");
    expect(joined).toContain("--dev-bind-try /dev/snd /dev/snd");
  });

  it("bwrap：-- 目录只保留最外层", async () => {
    const extended = await extendConfinedArgv(
      BWRAP_ARGV,
      rules({ access: [`-- ${deniedDir}`, `-- ${join(deniedDir, "secret")}`] }),
    );
    expect(extended).toEqual([
      ...BWRAP_ARGV.slice(0, BWRAP_ARGV.indexOf("--")),
      "--tmpfs",
      deniedDir,
      "--remount-ro",
      deniedDir,
      ...BWRAP_ARGV.slice(BWRAP_ARGV.indexOf("--")),
    ]);
  });

  it("bwrap：缺失的 -- 路径跳过", async () => {
    const extended = await extendConfinedArgv(
      BWRAP_ARGV,
      rules({ access: [`-- ${join(root, "missing")}`] }),
    );
    expect(extended).toEqual(BWRAP_ARGV);
  });

  it("Landlock：只追加可写授权（其 allow-list 无法表达子路径拒绝）", async () => {
    const extended = await extendConfinedArgv(
      LANDLOCK_ARGV,
      rules({ access: ["rw /cache", `-- ${deniedFile}`] }),
    );
    expect(extended).toEqual([
      "/launcher/landlock-run",
      "--ro",
      "/",
      "--rw",
      "/dev/null",
      "--rw",
      "/ws",
      "--rw",
      "/cache",
      "--",
      "bash",
    ]);
  });

  it("windows-acl：无表达，保留原 argv", async () => {
    const extended = await extendConfinedArgv(
      WINDOWS_ARGV,
      rules({ access: ["rw /cache", `-- ${deniedFile}`] }),
    );
    expect(extended).toEqual(WINDOWS_ARGV);
  });

  it("Seatbelt：r- 只 deny 写入，-- 才 deny 读", async () => {
    const profile = (
      await extendConfinedArgv(SEATBELT_ARGV, rules({ access: ["r- /config", "-- mise.toml"] }))
    )[2] as string;
    expect(profile).toContain('(deny file-write* (subpath "/config"))');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/ws/mise.toml"))');
  });

  it("Landlock：r- 无表达，只追加 rw", async () => {
    const extended = await extendConfinedArgv(
      LANDLOCK_ARGV,
      rules({ access: ["r- /config", "rw /cache"] }),
    );
    expect(extended).toEqual([
      "/launcher/landlock-run",
      "--ro",
      "/",
      "--rw",
      "/dev/null",
      "--rw",
      "/ws",
      "--rw",
      "/cache",
      "--",
      "bash",
    ]);
  });

  it("无法识别的 runner 在有规则时抛错（规则不能静默失效）", async () => {
    await expect(
      extendConfinedArgv(["/custom/runner", "--", "true"], rules({ access: ["-- x"] })),
    ).rejects.toThrow(/unrecognized sandbox runner argv/);
    await expect(
      extendConfinedArgv(["bwrap", "--ro-bind", "/", "/"], rules({ access: ["rw /cache"] })),
    ).rejects.toThrow(/no `--` separator/);
  });

  it("表达能力表与实现一致", () => {
    expect(DIALECT_CAPABILITIES.seatbelt.readOnly).toBe(true);
    expect(DIALECT_CAPABILITIES.seatbelt.denyReadWrite).toBe(true);
    expect(DIALECT_CAPABILITIES.bwrap).toEqual({
      allowWrite: true,
      readOnly: true,
      denyReadWrite: true,
      denyWriteOnly: false,
    });
    expect(DIALECT_CAPABILITIES.landlock.allowWrite).toBe(true);
    expect(DIALECT_CAPABILITIES.landlock.readOnly).toBe(false);
    expect(DIALECT_CAPABILITIES["windows-acl"].allowWrite).toBe(false);
    expect(DIALECT_CAPABILITIES["windows-acl"].readOnly).toBe(false);
  });
});
