import { describe, expect, it } from "vitest";
import {
  bwrapIpcArgs,
  DEFAULT_IPC_SERVICES,
  ipcMaskOf,
  isEmptyIpcMask,
  IPC_SERVICES,
  parseIpcMask,
  type IpcHost,
} from "../ipc.ts";

const ENV: NodeJS.ProcessEnv = {
  XDG_RUNTIME_DIR: "/run/user/1000",
  HOME: "/home/u",
  GNUPGHOME: "/home/u/.gnupg",
  SSH_AUTH_SOCK: "/run/user/1000/ssh-agent.socket",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
};

function host(existing: readonly string[], directories: readonly string[] = []): IpcHost {
  return {
    canonical: async (path) => path,
    kind: async (path) =>
      directories.includes(path) ? "directory" : existing.includes(path) ? "other" : undefined,
  };
}

function args(
  entries: string | readonly string[],
  existing: readonly string[],
  env: NodeJS.ProcessEnv = ENV,
  directories: readonly string[] = [],
): Promise<string[]> {
  return bwrapIpcArgs(ipcMaskOf(entries, env), env, host(existing, directories));
}

describe("parseIpcMask", () => {
  it("默认集合是六组", () => {
    expect(DEFAULT_IPC_SERVICES).toEqual([
      "gpg",
      "ssh",
      "docker",
      "podman",
      "containerd",
      "libvirt",
    ]);
  });

  it("空输入不隐藏任何端点", () => {
    expect(parseIpcMask(undefined)).toEqual({ services: [], paths: [] });
    expect(isEmptyIpcMask(parseIpcMask([]))).toBe(true);
    expect(isEmptyIpcMask(parseIpcMask(" \n "))).toBe(true);
  });

  it("命名组重复项只留一份", () => {
    expect(parseIpcMask(["ssh", "docker", "ssh"]).services).toEqual(["ssh", "docker"]);
  });

  it("命名组与自定义路径可以混写，数组与多行文本等价", () => {
    expect(parseIpcMask(["ssh", "docker", "/run/a.sock"])).toEqual({
      services: ["ssh", "docker"],
      paths: ["/run/a.sock"],
    });
    expect(parseIpcMask("ssh\ndocker\n/run/a.sock\n")).toEqual(
      parseIpcMask(["ssh", "docker", "/run/a.sock"]),
    );
  });

  it("自定义路径支持环境变量模板，展开后必须是绝对路径", () => {
    expect(ipcMaskOf(["{{ env.SOCK }}"], { SOCK: "/run/a.sock" })).toEqual({
      services: [],
      paths: ["/run/a.sock"],
    });
    expect(() => ipcMaskOf(["relative.sock"], {})).toThrow(/must be absolute/u);
    expect(() => ipcMaskOf(["{{ env.MISSING }}"], {})).toThrow(/unset environment variable/u);
  });
});

describe("bwrapIpcArgs", () => {
  it("全部命名组：gpg 目录为空只读 tmpfs，其余端点逐个绑定 /dev/null", async () => {
    expect(
      await args(
        [...IPC_SERVICES],
        [
          "/run/user/1000/gnupg",
          "/run/user/1000/bus",
          "/run/user/1000/ssh-agent.socket",
          "/home/u/.gnupg/S.gpg-agent",
          "/var/run/docker.sock",
        ],
        ENV,
        ["/run/user/1000/gnupg"],
      ),
    ).toEqual([
      "--tmpfs",
      "/run/user/1000/gnupg",
      "--remount-ro",
      "/run/user/1000/gnupg",
      "--ro-bind",
      "/dev/null",
      "/home/u/.gnupg/S.gpg-agent",
      "--ro-bind",
      "/dev/null",
      "/run/user/1000/bus",
      "--ro-bind",
      "/dev/null",
      "/run/user/1000/ssh-agent.socket",
      "--ro-bind",
      "/dev/null",
      "/var/run/docker.sock",
    ]);
  });

  it("只选一个命名组时只处理它自己的端点", async () => {
    expect(await args(["ssh"], ["/run/user/1000/ssh-agent.socket", "/run/user/1000/bus"])).toEqual([
      "--ro-bind",
      "/dev/null",
      "/run/user/1000/ssh-agent.socket",
    ]);
    expect(
      await args(["gpg"], ["/run/user/1000/gnupg", "/home/u/.gnupg/S.gpg-agent"], ENV, [
        "/run/user/1000/gnupg",
      ]),
    ).toEqual([
      "--tmpfs",
      "/run/user/1000/gnupg",
      "--remount-ro",
      "/run/user/1000/gnupg",
      "--ro-bind",
      "/dev/null",
      "/home/u/.gnupg/S.gpg-agent",
    ]);
  });

  it("gpg 覆盖 browser / dirmngr 等遗留 socket", async () => {
    const names = [
      "S.gpg-agent",
      "S.gpg-agent.extra",
      "S.gpg-agent.browser",
      "S.gpg-agent.ssh",
      "S.keyboxd",
      "S.scdaemon",
      "S.dirmngr",
    ];
    const result = await args(
      ["gpg"],
      ["/run/user/1000/gnupg", ...names.map((name) => `/home/u/.gnupg/${name}`)],
      ENV,
      ["/run/user/1000/gnupg"],
    );
    for (const name of names) {
      expect(result).toContain(`/home/u/.gnupg/${name}`);
    }
  });

  it("session-bus 同时覆盖标准路径与 DBUS_SESSION_BUS_ADDRESS 的 unix:path", async () => {
    const env = { ...ENV, DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/custom-bus;guid=abc" };
    expect(await args(["session-bus"], ["/run/user/1000/bus", "/tmp/custom-bus"], env)).toEqual([
      "--ro-bind",
      "/dev/null",
      "/run/user/1000/bus",
      "--ro-bind",
      "/dev/null",
      "/tmp/custom-bus",
    ]);
  });

  it("被目录掩掉的套接字不再单独绑定", async () => {
    const existing = [
      "/run/user/1000/gnupg",
      "/run/user/1000/gnupg/S.gpg-agent.ssh",
      "/run/user/1000/ssh-agent.socket",
    ];
    const env = { ...ENV, SSH_AUTH_SOCK: "/run/user/1000/gnupg/S.gpg-agent.ssh" };
    expect(await args(["gpg", "ssh"], existing, env, ["/run/user/1000/gnupg"])).toEqual([
      "--tmpfs",
      "/run/user/1000/gnupg",
      "--remount-ro",
      "/run/user/1000/gnupg",
    ]);
  });

  it("自定义目录与套接字按 stat 分类；不存在的路径跳过", async () => {
    expect(
      await args(
        ["/run/a.sock", "/run/missing.sock", "/run/agent", "/run/absent"],
        ["/run/a.sock", "/run/agent"],
        { ...ENV, XDG_RUNTIME_DIR: undefined, HOME: undefined, GNUPGHOME: undefined },
        ["/run/agent"],
      ),
    ).toEqual([
      "--tmpfs",
      "/run/agent",
      "--remount-ro",
      "/run/agent",
      "--ro-bind",
      "/dev/null",
      "/run/a.sock",
    ]);
  });

  it("嵌套目录只保留最外层，祖先的 tmpfs 已经隐藏后代", async () => {
    expect(
      await args(
        ["/run/user/1000", "/run/user/1000/gnupg"],
        ["/run/user/1000", "/run/user/1000/gnupg", "/run/user/1000/gnupg/S.gpg-agent"],
        ENV,
        ["/run/user/1000", "/run/user/1000/gnupg"],
      ),
    ).toEqual(["--tmpfs", "/run/user/1000", "--remount-ro", "/run/user/1000"]);
  });

  it("没有 XDG_RUNTIME_DIR 时退到 /run/user/<uid>；GNUPGHOME 缺省用 ~/.gnupg", async () => {
    const uid = process.getuid?.();
    const runtime = uid === undefined ? undefined : `/run/user/${String(uid)}`;
    const env = {
      XDG_RUNTIME_DIR: undefined,
      HOME: "/home/u",
      GNUPGHOME: undefined,
      SSH_AUTH_SOCK: undefined,
      DBUS_SESSION_BUS_ADDRESS: undefined,
    };
    const existing = [
      ...(runtime === undefined ? [] : [`${runtime}/gnupg`, `${runtime}/bus`]),
      "/home/u/.gnupg/S.keyboxd",
    ];
    const result = await args(
      ["gpg", "session-bus"],
      existing,
      env,
      runtime === undefined ? [] : [`${runtime}/gnupg`],
    );
    if (runtime !== undefined) {
      expect(result.slice(0, 4)).toEqual([
        "--tmpfs",
        `${runtime}/gnupg`,
        "--remount-ro",
        `${runtime}/gnupg`,
      ]);
      expect(result).toContain("/home/u/.gnupg/S.keyboxd");
    }
  });

  it("符号链接先解析到目标：目录与套接字都按目标挂载、判重", async () => {
    const runtime = "/run/user/1000";
    const gnupgLink = `${runtime}/gnupg`;
    const gnupgTarget = "/real/gnupg";
    const socketLink = "/run/ssh-agent.link";
    const socketTarget = "/run/ssh-agent.socket";
    const env: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: runtime };
    const host: IpcHost = {
      canonical: async (path) => {
        if (path === gnupgLink) return gnupgTarget;
        if (path === socketLink) return socketTarget;
        return path;
      },
      kind: async (path) => {
        if (path === gnupgTarget) return "directory";
        if (path === socketTarget) return "other";
        return undefined;
      },
    };

    expect(
      await bwrapIpcArgs(ipcMaskOf([gnupgLink, socketLink, socketTarget], env), env, host),
    ).toEqual([
      "--tmpfs",
      gnupgTarget,
      "--remount-ro",
      gnupgTarget,
      "--ro-bind",
      "/dev/null",
      socketTarget,
    ]);
  });
});
