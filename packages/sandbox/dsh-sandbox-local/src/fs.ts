import type { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";
import type {
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsTarget,
  FsVersion,
  FsWriteIntent,
  FsWriteOutcome,
} from "@deepseek-ai/dsh-fs";
import { LocalFileSystem } from "@deepseek-ai/dsh-fs-local";
import { upstreamConfigOf, type ResolvedConfig } from "./config.ts";
import type { SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import { isPathUnder } from "./containment.ts";
import { currentPresetOf, type RuleRuntime } from "./presets.ts";
import {
  isDenied,
  isReadOnly,
  writableRootsWith,
  type CompiledRules,
} from "./rules.ts";

// 规则源按**会话当前预设**现场重算（`access` / `presets` 是 volatile 引用，页面改完下一次编译就是新规则）。
// 读入口没有会话（上游 `ctx.fs.resolve` 只带 cwd）：解析入口只认部署基线，内容读取按所有来源的拒绝并集判定，
// 所以预设声明的 `--` 在任何预设下都拒读——宁可多拒，不可静默放行。
export class ConfigurableFileSystem extends LocalFileSystem {
  static inject = ["sandboxPolicy"];

  private readonly defaultMode: SandboxMode;

  constructor(
    ctx: Context,
    config: ResolvedConfig,
    private readonly rules: RuleRuntime,
  ) {
    super(ctx, upstreamConfigOf(config));
    this.defaultMode = ctx.sandboxPolicy.defaultMode;
  }

  override get sandboxMode(): SandboxMode {
    return this.defaultMode;
  }

  override async resolve(
    path: string,
    opts?: { cwd?: string; signal?: AbortSignal },
  ): Promise<FsTarget> {
    const target = await super.resolve(path, opts);
    // 部署基线（顶层 `access`）的拒绝仍在解析入口就拒：与替换前的语义一致。
    // 规则里的相对路径相对**会话工作区**解析（`opts.cwd` 只是目标路径的解析基准，见包 README 的条目语法）：
    // 读写两侧同一个基准，读被拒的文件才不会在写路径上被放行。
    this.assertNotDenied(this.baselineRules(), target.targetKey, target.displayPath);
    return target;
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.assertReadable(target);
    return super.readText(target, signal);
  }

  override async streamText(
    target: FsTarget,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<string>> {
    this.assertReadable(target);
    return super.streamText(target, signal);
  }

  override async readBytes(
    target: FsTarget,
    signal: AbortSignal | undefined,
    maxBytes: number,
  ): Promise<Uint8Array> {
    this.assertReadable(target);
    return super.readBytes(target, signal, maxBytes);
  }

  override async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    this.assertReadable(target);
    return super.readByteRange(target, range, signal);
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    this.assertReadable(target);
    return super.listDir(target, signal);
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    return super.writeText(
      await this.checkedTarget(target, sandboxPolicy),
      content,
      expected,
      signal,
    );
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return super.editText(await this.checkedTarget(target, sandboxPolicy), edit, expected, signal);
  }

  // 解析入口（没有会话）的规则：部署基线。
  private baselineRules(): CompiledRules {
    return this.rules.rulesFor(this.ctx.sandboxPolicy.resolve().workspaceRoot, undefined);
  }

  // 读入口（没有会话）的规则：所有来源的拒绝并集。
  private assertReadable(target: FsTarget): void {
    const rules = this.rules.readRulesFor(this.ctx.sandboxPolicy.resolve().workspaceRoot);
    if (isDenied(rules, target.targetKey)) {
      throw new FsError(
        `cannot access "${target.displayPath}": file access denied by the configured "--" rules`,
        "FS_SANDBOX_DENIED",
      );
    }
  }

  private assertNotDenied(
    rules: CompiledRules,
    canonicalTarget: string,
    displayPath: string,
  ): void {
    if (!isDenied(rules, canonicalTarget)) return;
    throw new FsError(
      `cannot access "${displayPath}": file access denied by the configured "--" rules`,
      "FS_SANDBOX_DENIED",
    );
  }

  private assertWritable(rules: CompiledRules, canonicalTarget: string, displayPath: string): void {
    this.assertNotDenied(rules, canonicalTarget, displayPath);
    if (!isReadOnly(rules, canonicalTarget)) return;
    throw new FsError(
      `cannot write "${displayPath}": path is read-only by the configured "r-" rule`,
      "FS_SANDBOX_DENIED",
    );
  }

  private async checkedTarget(
    target: FsTarget,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsTarget> {
    const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve();
    // 写入口按**这个会话当前预设**的合成规则（基线 + 该预设的追加）；会话缺席（agentless）吃基线。
    const preset = currentPresetOf(this.ctx, policy.sessionId);
    const rules = this.rules.rulesFor(policy.workspaceRoot, preset);
    this.assertWritable(rules, target.targetKey, target.displayPath);
    const { mode } = policy;
    if (mode === "danger-full-access") return target;
    if (mode === "read-only") {
      throw new FsError(
        `cannot write "${target.displayPath}": file access denied under read-only mode`,
        "FS_SANDBOX_DENIED",
      );
    }
    const fresh = await super.resolve(target.displayPath);
    this.assertWritable(rules, fresh.targetKey, fresh.displayPath);
    for (const root of writableRootsWith(rules, policy)) {
      if (await isPathUnder(fresh.targetKey, root)) return fresh;
    }
    throw new FsError(
      `cannot write "${target.displayPath}": file access denied under workspace-write mode`,
      "FS_SANDBOX_DENIED",
    );
  }
}

export default ConfigurableFileSystem;
