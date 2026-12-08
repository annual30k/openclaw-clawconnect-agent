import { ensureHermesApiServer, type HermesApiBootstrapOptions, type HermesApiBootstrapResult } from "./hermes-api-bootstrap.js";
import { runHermes } from "./hermes-runtime-process.js";

/** Hermes API Server 在 Hermes 配置里的平台名（`platform_toolsets.api_server`）。 */
export const HERMES_API_SERVER_PLATFORM = "api_server";
/**
 * 移动端轮次每轮都预载 file-transfer 技能，它要求 `terminal` toolset。
 * API Server 平台未启用 terminal 时，Agent 只能回退到没有正文增量的 CLI 路径。
 */
export const HERMES_API_REQUIRED_TOOLSET = "terminal";

export type HermesApiToolsetResult = "already-enabled" | "enabled" | "unavailable";

export interface HermesApiRuntimePreparation {
  api: HermesApiBootstrapResult;
  terminalToolset: HermesApiToolsetResult | "skipped";
}

type RunHermesCommand = (args: string[]) => string;

/**
 * 读取 `hermes tools list --platform api_server` 中 terminal 行的启用状态。
 * 只认“独立单词 enabled/disabled + 空白 + 精确 toolset 名”的行；状态图标（✓/✗）不参与判断，
 * 因为 Windows 控制台代码页下图标可能乱码并与状态词粘连（如 `?enabled  terminal`）。
 * 无法识别时返回 undefined，由调用方显式报告“无法确认”，而不是猜测。
 */
export function parseHermesToolsetState(listOutput: string, toolset: string): "enabled" | "disabled" | undefined {
  const escaped = toolset.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|[^A-Za-z_])(enabled|disabled)[ \\t]+${escaped}(?=[ \\t]|\\r?$)`, "m");
  const match = listOutput.match(pattern);
  return match ? match[1] as "enabled" | "disabled" : undefined;
}

/**
 * 确保 Hermes API Server 平台启用 terminal toolset（幂等）。
 * 通过 Hermes 官方 `hermes tools enable --platform api_server terminal` 修改配置并回读校验；
 * Hermes 版本不支持该命令或校验失败时返回 "unavailable"，不抛错——API 仍可用于非文件轮次，
 * 只是移动端轮次会按既有规则回退 CLI。
 */
export function ensureHermesApiTerminalToolset(run: RunHermesCommand = (args) => runHermes(args)): HermesApiToolsetResult {
  const listArgs = ["tools", "list", "--platform", HERMES_API_SERVER_PLATFORM];
  try {
    const before = parseHermesToolsetState(run(listArgs), HERMES_API_REQUIRED_TOOLSET);
    if (before === "enabled") return "already-enabled";
    if (before === undefined) return "unavailable";
    run(["tools", "enable", "--platform", HERMES_API_SERVER_PLATFORM, HERMES_API_REQUIRED_TOOLSET]);
    const after = parseHermesToolsetState(run(listArgs), HERMES_API_REQUIRED_TOOLSET);
    return after === "enabled" ? "enabled" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * pair/install 时准备 Hermes API 运行时：先确保 API Server 平台的 terminal toolset，再确保 API Server 本身。
 * toolset 变更需要 Hermes gateway 重启才生效：API 刚被配置时 ensureHermesApiServer 已重启；
 * API 原本就绪时由这里补一次重启。显式本地（CLI）模式不改动 Hermes 配置。
 */
export function prepareHermesApiRuntime(options: HermesApiBootstrapOptions = {}): HermesApiRuntimePreparation {
  const env = options.env ?? process.env;
  const configuredMode = env.CLAWCONNECT_HERMES_RUNTIME_MODE?.trim().toLowerCase();
  if (configuredMode === "local" || configuredMode === "cli" || configuredMode === "native") {
    return { api: "explicit-local", terminalToolset: "skipped" };
  }
  const run = options.runHermesCommand ?? ((args: string[]) => runHermes(args));
  const terminalToolset = ensureHermesApiTerminalToolset(run);
  const api = ensureHermesApiServer({ ...options, runHermesCommand: run });
  if (api === "already-ready" && terminalToolset === "enabled") {
    run(["gateway", "restart"]);
  }
  return { api, terminalToolset };
}
