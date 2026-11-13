// 按权限预设的配置（`presets.<名>.access`）：
//
// - 顶层 `access` 是**部署基线**，每个预设都吃；预设条目是**追加**——只加不减，所以选一个预设不会放松部署围栏。
// - 有会话的入口（子进程 `confine` 与 `writeText` / `editText`）用**这个会话当前预设**的合成规则；
//   当前预设读 `ctx.permissionPresets.current(session)`（`/permission <名>` 选中的那个，含自定义名）。
// - 读入口（上游 `ctx.fs.resolve` / 内容读取方法）**拿不到会话**：取所有来源的拒绝并集，任一预设声明的 `--`
//   对所有预设的读取都生效（宁可多拒，不可静默放行）。
//
// `permission-presets` 不是本包的依赖：headless 部署可以没有它（与 `policy.ts` 读 `ctx.approval` 同一手法）。

import type { Context } from "@deepseek-ai/cordis";
import type { Session, SessionId } from "@deepseek-ai/dsh-session";
import { compileRules, ruleSourceOf, type CompiledRules, type RuleSource } from "./rules.ts";

/** One preset's additional entries, as resolved (the volatile snapshot's array is read-only). */
export interface PresetAccessEntries {
  readonly access?: string | readonly string[];
}

/** The two config layers this module resolves. */
export interface AccessLayers {
  /** Deployment baseline: applies to every preset. */
  readonly access: string | readonly string[] | undefined;
  /** Per-preset additions, keyed by the `/permission <name>` preset name. */
  readonly presets: Readonly<Record<string, PresetAccessEntries>>;
}

/** The piece of `ctx.permissionPresets` this package reads. */
interface PermissionPresetServiceLike {
  /** The effective preset name for one session (`custom` when no configured preset matches). */
  current(session: Session): string;
}

/** The optional permission-preset service; absent in headless deployments. */
function permissionPresetsOf(ctx: Context): PermissionPresetServiceLike | undefined {
  // `ctx.get` 的键面由上游包声明，本包不为一个可选服务引入它的类型（peer 面保持最小）。
  const lookup = ctx.get.bind(ctx) as unknown as (name: string) => unknown;
  return lookup("permissionPresets") as PermissionPresetServiceLike | undefined;
}

/** The session's current preset name, or `undefined` when it cannot be read yet. */
function currentPreset(ctx: Context, session: Session): string | undefined {
  const presets = permissionPresetsOf(ctx);
  if (presets === undefined) return undefined;
  try {
    return presets.current(session);
  } catch {
    // 投影还没注册完（激活期）或会话还没有权限事实：按"读不到预设"处理，回落部署基线。
    return undefined;
  }
}

/**
 * The current preset for a session id, resolved through the session store.
 * @param ctx - the plugin context (the sessions and permission-preset services are optional services).
 * @param sessionId - the session carried by `SandboxExecutionPolicy.sessionId`.
 * @returns the preset name, or `undefined` for agentless calls and unreadable services.
 */
export function currentPresetOf(ctx: Context, sessionId: SessionId | undefined): string | undefined {
  if (sessionId === undefined) return undefined;
  const session = ctx.get("sessions")?.get(sessionId);
  return session === undefined ? undefined : currentPreset(ctx, session);
}

/**
 * A per-session rule resolver for the runtime-context text (which has the session but no policy).
 * @param ctx - the plugin context.
 * @param catalog - the configured layers.
 * @returns the effective rule source for one session.
 */
export function sessionRuleSourceOf(
  ctx: Context,
  catalog: AccessCatalog,
): (session: Session) => RuleSource {
  return (session) => catalog.sourceFor(currentPreset(ctx, session));
}

/** First occurrence wins: preset entries repeat baseline lines often enough to matter in the prompt text. */
function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Resolves the volatile config layers into rule sources, once per call (edits apply on the next compile). */
export class AccessCatalog {
  constructor(
    private readonly layers: () => AccessLayers,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** The deployment baseline every preset eats. */
  baseline(): RuleSource {
    return ruleSourceOf(this.layers().access, this.env);
  }

  /**
   * The effective rules for one preset: baseline + that preset's additional entries (additive only).
   * @param preset - the current preset name; `undefined`/`custom`/an unknown name eats the baseline alone.
   * @returns the merged rule source.
   */
  sourceFor(preset: string | undefined): RuleSource {
    const layers = this.layers();
    const entry =
      preset !== undefined && Object.hasOwn(layers.presets, preset)
        ? layers.presets[preset]
        : undefined;
    const baseline = ruleSourceOf(layers.access, this.env);
    const extra = ruleSourceOf(entry?.access, this.env);
    return {
      allowWrite: unique([...baseline.allowWrite, ...extra.allowWrite]),
      readOnly: unique([...baseline.readOnly, ...extra.readOnly]),
      deny: unique([...baseline.deny, ...extra.deny]),
    };
  }

  /** Baseline plus each configured preset's effective source (the degraded-capability warning surface). */
  sources(): readonly RuleSource[] {
    const layers = this.layers();
    return [
      ruleSourceOf(layers.access, this.env),
      ...Object.keys(layers.presets).map((preset) => this.sourceFor(preset)),
    ];
  }

  /**
   * The read entry's fail-closed deny set: baseline plus every preset's additional `--` entries.
   * @returns a rule source with only denies (read has no write/read-only/device effect).
   */
  readSource(): RuleSource {
    const layers = this.layers();
    const baseline = ruleSourceOf(layers.access, this.env);
    const extras = Object.values(layers.presets).flatMap(
      (entry) => ruleSourceOf(entry.access, this.env).deny,
    );
    return { allowWrite: [], readOnly: [], deny: unique([...baseline.deny, ...extras]) };
  }
}

/** Compiles and caches rule sources per workspace + preset; a volatile edit invalidates by key. */
export class RuleRuntime {
  private readonly compiled = new Map<string, CompiledRules>();

  constructor(private readonly catalog: AccessCatalog) {}

  /**
   * The effective compiled rules for one session preset.
   * @param workspaceRoot - the session workspace the relative rule paths resolve against.
   * @param preset - the session's current preset name, when known.
   * @returns the compiled rules.
   */
  rulesFor(workspaceRoot: string, preset: string | undefined): CompiledRules {
    const source = this.catalog.sourceFor(preset);
    return this.cached(`${workspaceRoot}\u0000${preset ?? ""}\u0000${JSON.stringify(source)}`, source, workspaceRoot);
  }

  /**
   * The compiled deny set the read entry enforces (no session is available there).
   * @param workspaceRoot - the deployment workspace root the relative rule paths resolve against.
   * @returns the compiled union deny rules.
   */
  readRulesFor(workspaceRoot: string): CompiledRules {
    const source = this.catalog.readSource();
    return this.cached(`${workspaceRoot}\u0000\u0001read\u0000${JSON.stringify(source)}`, source, workspaceRoot);
  }

  private cached(key: string, source: RuleSource, workspaceRoot: string): CompiledRules {
    const hit = this.compiled.get(key);
    if (hit !== undefined) return hit;
    const compiled = compileRules(source, workspaceRoot);
    this.compiled.set(key, compiled);
    return compiled;
  }
}
