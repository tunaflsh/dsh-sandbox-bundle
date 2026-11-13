import type { Context } from "@deepseek-ai/cordis";
import type { ConfinedArgv, SandboxPolicy } from "@deepseek-ai/dsh-sandbox";
import { LocalSandboxProvider } from "@deepseek-ai/dsh-sandbox-local";
import { upstreamConfigOf, type ResolvedConfig } from "./config.ts";
import { extendConfinedArgv } from "./dialects.ts";
import { currentPresetOf, type RuleRuntime } from "./presets.ts";
import { isEmptyRules, withoutAllowRoots } from "./rules.ts";

export class ConfigurableSandboxProvider extends LocalSandboxProvider {
  constructor(
    ctx: Context,
    config: ResolvedConfig,
    private readonly rules: RuleRuntime,
  ) {
    // 上游基类读的是**值**：装配事实在页面上只读可见，改它们要重挂这一行（重挂后重新解析）。
    super(ctx, upstreamConfigOf(config));
  }

  override async confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    const confined = await super.confine(argv, policy, signal);
    // 子进程按**这个会话当前预设**的合成规则（基线 + 该预设的追加）；`sessionId` 缺席（agentless）吃基线。
    const preset = currentPresetOf(this.ctx, policy.sessionId);
    const rules = this.rules.rulesFor(policy.workspaceRoot, preset);
    const effective = policy.mode === "workspace-write" ? rules : withoutAllowRoots(rules);
    if (isEmptyRules(effective)) return confined;
    return { ...confined, argv: await extendConfinedArgv(confined.argv, effective) };
  }
}

export default ConfigurableSandboxProvider;
