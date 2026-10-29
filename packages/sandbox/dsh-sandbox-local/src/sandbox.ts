import type { Context } from "@deepseek-ai/cordis";
import type { ConfinedArgv, SandboxPolicy } from "@deepseek-ai/dsh-sandbox";
import { LocalSandboxProvider } from "@deepseek-ai/dsh-sandbox-local";
import { upstreamConfigOf, type ResolvedConfig } from "./config.ts";
import {
  dialectOf,
  extendConfinedArgv,
  insertBeforeSeparator,
  type SandboxDialect,
} from "./dialects.ts";
import { bwrapIpcArgs, ipcMaskOf, isEmptyIpcMask } from "./ipc.ts";
import {
  compileRules,
  isEmptyRules,
  ruleSourceOf,
  withoutAllowRoots,
  type CompiledRules,
  type RuleSource,
} from "./rules.ts";

export class ConfigurableSandboxProvider extends LocalSandboxProvider {
  private readonly access: ResolvedConfig["access"];

  private readonly ipc: ResolvedConfig["ipc"];

  private readonly compiled = new Map<string, CompiledRules>();

  private ipcWarningEmitted = false;

  constructor(ctx: Context, config: ResolvedConfig) {
    // 上游基类读的是**值**：装配事实在页面上只读可见，改它们要重挂这一行（重挂后重新解析）。
    super(ctx, upstreamConfigOf(config));
    this.access = config.access;
    this.ipc = config.ipc;
  }

  // 规则源现场重算：`access` 是 volatile 引用，页面改完下一次编译就是新规则。
  private get source(): RuleSource {
    return ruleSourceOf(this.access.get(), process.env);
  }

  override async confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    const confined = await super.confine(argv, policy, signal);
    const rules = this.rulesFor(policy.workspaceRoot);
    const effective = policy.mode === "workspace-write" ? rules : withoutAllowRoots(rules);
    let confinedArgv = confined.argv;
    if (!isEmptyRules(effective)) {
      confinedArgv = extendConfinedArgv(confinedArgv, effective);
    }
    const mask = ipcMaskOf(this.ipc.get(), process.env);
    if (!isEmptyIpcMask(mask)) {
      const dialect = dialectOf(confinedArgv);
      if (dialect === "bwrap") {
        confinedArgv = insertBeforeSeparator(confinedArgv, await bwrapIpcArgs(mask, process.env));
      } else {
        this.warnIpcUnsupported(dialect);
      }
    }
    return confinedArgv === confined.argv ? confined : { ...confined, argv: confinedArgv };
  }

  // One warning per provider: the selected runner is stable for the host.
  private warnIpcUnsupported(dialect: SandboxDialect | undefined): void {
    if (this.ipcWarningEmitted || process.platform !== "linux") return;
    this.ipcWarningEmitted = true;
    this.ctx.logger.warn(
      `sandbox-local: ipc masks require the bwrap runner; this host selected ` +
        `${dialect ?? "an unrecognized runner"}, so the configured endpoints stay reachable ` +
        "from confined subprocesses",
    );
  }

  // 编译结果按「工作区 + 当前 access」缓存：access 是页面可改的引用，改了就是另一份规则。
  private rulesFor(workspaceRoot: string): CompiledRules {
    const access = this.access.get();
    const key = `${workspaceRoot}\u0000${JSON.stringify(access ?? null)}`;
    const cached = this.compiled.get(key);
    if (cached !== undefined) return cached;
    const compiled = compileRules(ruleSourceOf(access, process.env), workspaceRoot);
    this.compiled.set(key, compiled);
    return compiled;
  }
}

export default ConfigurableSandboxProvider;
