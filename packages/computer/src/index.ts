export {
  AgentDesktop,
  blockingWorkspaces,
  DesktopError,
  DesktopPausedError,
  DESKTOP_SIZES,
  desktopConfig,
  drawingWorkspace,
  findSpawned,
  nestedCommand,
  nestedWindowRules,
  parseSize,
  placement,
  spawnNested,
} from "./desktop.js";
export type { AgentDesktopOptions, DesktopExitReason, DesktopSize, Launch, LaunchOptions, NestedInstance, NestedSpawnOptions, Placement } from "./desktop.js";
export { hideWindowLua, hostWindowMove, showWindowLua, watchHost } from "./leak-watch.js";
export type { HostEvent, HostLeak, HostWatch, WatchedDesktop } from "./leak-watch.js";
export { DesktopHypr, desktopRequestRefusal, Hypr, HyprError, hostInstance, listInstances, luaCode } from "./hypr.js";
export type { HyprClient, HyprInstance, HyprOptions, HyprWorkspaceRef, ShownWorkspaces } from "./hypr.js";
export { luaCall, luaString, luaValue, shellCommand, shellQuote } from "./lua-escape.js";
export type { LuaValue } from "./lua-escape.js";
export {
  a11yServiceFile,
  applyEnv,
  assertLaunchEnv,
  assertPrivateRuntimeDir,
  busDaemonEnv,
  desktopExecQuote,
  envCommand,
  findNoNewPrivs,
  helperEnv,
  Isolation,
  isReservedEnv,
  mimeappsList,
  NO_SESSION_BUS,
  NO_SYSTEM_BUS,
  openDesktopEntry,
  openShim,
  pkexecShim,
  privateBusConfig,
  profileEnv,
  profileHome,
  realRuntimeDir,
  SESSION_ENV,
} from "./isolation.js";
export type { EnvPlan, IsolationOptions, ProfileHome } from "./isolation.js";
export { capture, CaptureError, grimArgs, imageSize } from "./capture.js";
export type { CaptureFormat, CaptureOptions } from "./capture.js";
export { InputError, keyComboArgs, Pointer, pointerLine, pressKeys, typeText, userKey } from "./input.js";
export type { DomKey, KeyboardOptions, PointerButton, PointerCommand, PointerOptions } from "./input.js";
export { ownerAlive, reapOrphans, removeInstanceDir, scanEnv, scanMarked } from "./reaper.js";
export { bridgeSocketName, sweepBridgeSockets, sweepFreshProfiles, sweepStale, sweepTmpDirs } from "./sweep.js";
export type { SweepOptions, SweepResult } from "./sweep.js";
export type { MarkedProcess, ReapOptions, ReapResult } from "./reaper.js";
export { checkDependencies, findA11yLauncher, findA11yRegistry, isSupportedHyprland, MIN_HYPRLAND, parseHyprlandVersion } from "./deps.js";
export type { CheckOptions, ComputerSupport, DependencyId, DependencyStatus, HyprlandVersion } from "./deps.js";
export { assertDesktopId, DESKTOP_MARKER, DESKTOP_RECORD, LAUNCH_MARKER, OWNER_MARKER, ownerToken, parseOwner, readDesktopRecord, writeDesktopRecord } from "./markers.js";
export type { DesktopRecord } from "./markers.js";
export { assertAgentSocket } from "./socket.js";
export { findExecutable, isRunning, liveStartTime, parseEnviron, processRef, readEnviron, runFile } from "./proc.js";
export type { ProcessRef, Runner, RunOptions, RunResult } from "./proc.js";
export { spawnSupervisor, superviseOwner } from "./supervisor.js";
export type { SupervisorConfig } from "./supervisor.js";
export { watchResponsive } from "./watchdog.js";
export type { WatchdogOptions } from "./watchdog.js";
export { readClipboard, writeClipboard, ClipboardError } from "./clipboard.js";
export type { ClipboardOptions } from "./clipboard.js";
export { applicationDirs, entryIdentity, launchArgv, listDesktopEntries, matchesQuery, parseDesktopEntry, parseExec, realProgram } from "./apps.js";
export type { DesktopEntry, LaunchInput, ListAppsOptions } from "./apps.js";
export { AuditLog, auditArgs, auditFileName } from "./audit.js";
export type { AuditEntry } from "./audit.js";
export {
  BRIDGE_SOCKET_ENV,
  BRIDGE_TOKEN_ENV,
  errorResult,
  LineSplitter,
  MAX_REPLY_BYTES,
  MAX_REQUEST_BYTES,
  MCP_SERVER_NAME,
  parseBridgeReply,
  parseBridgeRequest,
  resultError,
  textResult,
  ToolError,
} from "./bridge-protocol.js";
export type { BridgeCall, BridgeCancel, BridgeReply, BridgeRequest, ComputerErrorCode, ToolContent, ToolResult } from "./bridge-protocol.js";
export { BridgeServer, bridgeSocketPath } from "./bridge.js";
export type { BridgeServerOptions } from "./bridge.js";
export { BridgeClient } from "./bridge-client.js";
export type { BridgeClientOptions } from "./bridge-client.js";
export { McpServer, MCP_PROTOCOL_VERSIONS } from "./mcp.js";
export type { JsonRpcResponse, McpServerOptions } from "./mcp.js";
export { runStdioServer } from "./mcp-server.js";
export type { StdioServerOptions } from "./mcp-server.js";
export { appClass, blockText, CLASS_SETTING, CLASS_WARNING, decideAccess, grantKey, hardBlock, sameApp } from "./policy.js";
export type { AccessDecision, AppClass, AppIdentity, BlockReason } from "./policy.js";
export { RISK_CATEGORIES, riskDecision } from "./risk.js";
export type { ConfirmRisky, RiskCategory, RiskDecision } from "./risk.js";
export { MAX_ALLOWED_BY, userSaid } from "./user-words.js";
export {
  APP_ID,
  DEFAULT_COMPUTER_SETTINGS,
  DESKTOP_SIZE_OPTIONS,
  normalizeComputerSettings,
  rebaseAppAccess,
  WATCH_WORKSPACES,
  withAppAccess,
  withSiteAccess,
} from "./settings.js";
export type { AccessScope, AppAccess, AppAccessSetting, ComputerSettings, DesktopSizeSetting } from "./settings.js";
export { ComputerService, desktopIdFor, profileFor } from "./service.js";
export { BROWSER_EXTENSION_ID, BROWSER_HOST_NAME, BROWSER_PROTOCOL, BrowserHub, BrowserHubBusy, browserSocketPath } from "./browser-hub.js";
export type { BrowserChat, BrowserConnection, BrowserHubOptions } from "./browser-hub.js";
export { BROWSERS, browserLaunch, browserInstallPaths, browserSetup, installBrowserHost, refreshBrowserHost, uninstallBrowserHost } from "./browser-install.js";
export type { BrowserInstallPaths, BrowserSetup, InstallOptions } from "./browser-install.js";
export { BLOCKED_SITES, blockedUrl, grantedSite, normalizeSite, normalizeSites, savedSiteAccess, siteGrant, siteOf, withinSite } from "./browser-sites.js";
export type { SiteAccess } from "./browser-sites.js";
export { BROWSER_ACTING_TOOLS, BROWSER_INSTRUCTIONS, BROWSER_TOOL_NAMES, BROWSER_TOOLS, isBrowserToolName, parseBrowserToolArgs, tabNumber } from "./browser-tools.js";
export type { BrowserToolArgs, BrowserToolName } from "./browser-tools.js";
export { BrowserRunner, formatSnapshot } from "./browser-run.js";
export type { BrowserCallContext, PageElement } from "./browser-run.js";
export type {
  ChatComputerState,
  ComputerChat,
  ComputerPrompt,
  ComputerServiceOptions,
  ComputerState,
  ComputerWindowState,
  LiveFrame,
  PromptAnswer,
  PromptTab,
  PromptApp,
  SuspendedApp,
  UserInput,
} from "./service.js";
export { describeCall, isRefusal } from "./log.js";
export type { ComputerAction } from "./log.js";
export {
  instructionsFor,
  isMacToolName,
  isToolName,
  MAC_SERVER_INSTRUCTIONS,
  MAC_TOOL_NAMES,
  MAC_TOOLS,
  MAC_WINDOW_ID,
  parseMacToolArgs,
  parseToolArgs,
  SERVER_INSTRUCTIONS,
  TOOL_NAMES,
  TOOLS,
  toolsFor,
  WINDOW_ID,
} from "./tools.js";
export type { JsonSchema, MacToolArgs, MacToolName, ToolArgs, ToolDefinition, ToolName } from "./tools.js";
export { LiveView } from "./live-view.js";
export { McpHttpServer, MAX_HTTP_BODY } from "./mcp-http.js";
export type { McpHttpServerOptions } from "./mcp-http.js";
export { descendsFrom, loopbackClients, startedBy } from "./peer.js";
export { checkLaunchArgs, LAUNCH_SWITCHES, launchUrl } from "./launch-args.js";
export type { LiveMode, LiveViewOptions, LiveViewStats, LiveWatch } from "./live-view.js";
export * from "./macos/index.js";
export { computerPlatform } from "./platform.js";
export type { ComputerPlatform } from "./platform.js";
export { AtspiClient, AtspiError, compactTree } from "./atspi.js";
export type { AtspiNode, AtspiOptions, AtspiTree } from "./atspi.js";
export { captureUserWindow, hostSession, isUserWindow, userA11yBuses } from "./user-windows.js";
export type { A11yBuses, UserSession } from "./user-windows.js";
export { buildPlugin, HyprPlugin, hyprlandHeaders, PluginError, selfTest } from "./plugin.js";
export type { PluginBuild } from "./plugin.js";

export { createScreenHost } from "./remote/screen-host.js";
export type * from "./remote/types.js";
