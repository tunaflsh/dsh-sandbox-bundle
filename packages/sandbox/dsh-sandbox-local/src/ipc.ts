import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { expandEnvTemplates } from "./rules.ts";

// IPC endpoints a confined command inherits from the harness uid. A socket is
// authority, not a file effect; only bwrap can replace it per execution.

/** The named endpoint groups `ipc` accepts. */
export const IPC_SERVICES = [
  "gpg",
  "ssh",
  "session-bus",
  "docker",
  "podman",
  "containerd",
  "libvirt",
] as const;

export type IpcService = (typeof IPC_SERVICES)[number];

/** The groups masked by default. */
export const DEFAULT_IPC_SERVICES: readonly IpcService[] = [
  "gpg",
  "ssh",
  "docker",
  "podman",
  "containerd",
  "libvirt",
];

/** Parsed `ipc` entries before environment expansion. */
export interface IpcMaskSource {
  readonly services: readonly IpcService[];
  readonly paths: readonly string[];
}

/** Filesystem probe seam; tests inject a fake. */
export interface IpcHost {
  /** Resolve symlinks: bwrap refuses to mount on a symlink destination. */
  readonly canonical: (path: string) => Promise<string | undefined>;
  readonly kind: (path: string) => Promise<"directory" | "other" | undefined>;
}

const REAL_HOST: IpcHost = {
  canonical: async (path) => {
    try {
      return await realpath(path);
    } catch {
      return undefined;
    }
  },
  kind: async (path) => {
    try {
      return (await stat(path)).isDirectory() ? "directory" : "other";
    } catch {
      return undefined;
    }
  },
};

/** Parse `ipc` entries: named services or host paths. */
export function parseIpcMask(input: string | readonly string[] | undefined): IpcMaskSource {
  const services = new Set<IpcService>();
  const paths: string[] = [];
  const lines = (input === undefined ? [] : typeof input === "string" ? [input] : [...input])
    .flatMap((value) => value.split(/\r?\n/u))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    if ((IPC_SERVICES as readonly string[]).includes(line)) {
      services.add(line as IpcService);
    } else {
      paths.push(line);
    }
  }

  return { services: [...services], paths };
}

/** Expand `{{ env.NAME }}` templates in the custom entries. */
export function ipcMaskOf(
  input: string | readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): IpcMaskSource {
  const parsed = parseIpcMask(input);
  return {
    services: parsed.services,
    paths: parsed.paths.map((path) => {
      const expanded = expandEnvTemplates(path, env);
      if (!isAbsolute(expanded)) {
        throw new Error(
          `sandbox ipc: path ${JSON.stringify(expanded)} must be absolute ` +
            "(relative paths have no session-workspace meaning for host IPC endpoints)",
        );
      }
      return expanded;
    }),
  };
}

/** Whether the source names at least one endpoint (before existence probing). */
export function isEmptyIpcMask(mask: IpcMaskSource): boolean {
  return mask.services.length === 0 && mask.paths.length === 0;
}

function isUnder(path: string, root: string): boolean {
  if (path === root) return true;
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** `$XDG_RUNTIME_DIR`, or the uid's conventional runtime directory. */
function runtimeDirectoryOf(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env.XDG_RUNTIME_DIR;
  if (configured !== undefined && isAbsolute(configured)) return configured;
  const uid = process.getuid?.();
  return uid === undefined ? undefined : `/run/user/${String(uid)}`;
}

function optionalAbsolute(value: string | undefined): string[] {
  return value !== undefined && value.length > 0 && isAbsolute(value) ? [value] : [];
}

const SERVICE_PATHS: Record<IpcService, (env: NodeJS.ProcessEnv) => readonly string[]> = {
  gpg: (env) => {
    const runtime = runtimeDirectoryOf(env);
    const gnupg =
      env.GNUPGHOME !== undefined && isAbsolute(env.GNUPGHOME)
        ? env.GNUPGHOME
        : env.HOME !== undefined && isAbsolute(env.HOME)
          ? join(env.HOME, ".gnupg")
          : undefined;
    return [
      ...(runtime === undefined ? [] : [join(runtime, "gnupg")]),
      ...(gnupg === undefined
        ? []
        : [
            "S.gpg-agent",
            "S.gpg-agent.extra",
            "S.gpg-agent.browser",
            "S.gpg-agent.ssh",
            "S.keyboxd",
            "S.scdaemon",
            "S.dirmngr",
          ].map((name) => join(gnupg, name))),
    ];
  },
  ssh: (env) => optionalAbsolute(env.SSH_AUTH_SOCK),
  "session-bus": (env) => {
    const runtime = runtimeDirectoryOf(env);
    const bus = /(?:^|;)unix:path=([^;,]+)/u.exec(env.DBUS_SESSION_BUS_ADDRESS ?? "");
    return [
      ...(runtime === undefined ? [] : [join(runtime, "bus")]),
      ...optionalAbsolute(bus?.[1]),
    ];
  },
  docker: () => ["/var/run/docker.sock", "/run/docker.sock"],
  podman: () => ["/run/podman/podman.sock", "/var/run/podman/podman.sock"],
  containerd: () => ["/run/containerd/containerd.sock"],
  libvirt: () => ["/run/libvirt/libvirt-sock"],
};

/**
 * bwrap mounts for the configured endpoints: an empty read-only tmpfs for
 * directories, `/dev/null` for sockets. Missing paths are skipped.
 */
export async function bwrapIpcArgs(
  mask: IpcMaskSource,
  env: NodeJS.ProcessEnv,
  host: IpcHost = REAL_HOST,
): Promise<string[]> {
  const paths = [...mask.paths];
  for (const service of mask.services) paths.push(...SERVICE_PATHS[service](env));

  const resolved: string[] = [];
  for (const path of paths) {
    if (!isAbsolute(path)) continue;
    const canonical = await host.canonical(path);
    if (canonical !== undefined && !resolved.includes(canonical)) resolved.push(canonical);
  }
  const directories: string[] = [];
  const sockets: string[] = [];
  for (const path of resolved) {
    const kind = await host.kind(path);
    if (kind === "directory") directories.push(path);
    else if (kind === "other") sockets.push(path);
  }

  // An ancestor mask already hides every descendant; the descendant mount would
  // also point into the new empty tmpfs, where its target does not exist.
  const outermost = directories.filter(
    (path) => !directories.some((other) => other !== path && isUnder(path, other)),
  );
  const visibleDirectories = outermost.sort(
    (left, right) => left.length - right.length || left.localeCompare(right),
  );
  const visibleSockets = sockets
    .filter((socket) => !visibleDirectories.some((directory) => isUnder(socket, directory)))
    .sort((left, right) => left.localeCompare(right));

  const args: string[] = [];
  for (const directory of visibleDirectories) {
    args.push("--tmpfs", directory, "--remount-ro", directory);
  }
  for (const socket of visibleSockets) args.push("--ro-bind", "/dev/null", socket);
  return args;
}
