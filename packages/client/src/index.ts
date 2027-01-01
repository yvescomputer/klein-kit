export { connect, KleinClient } from "./client.js";
export type { WorkspaceFile, WorkspaceOps, WorkspaceReview, WorkspaceSnapshot, WorkingCopyInfo, IsolatedWorkspace, CommandRequest, CommandSummary, CommandResult, CommandArtifact, MachineHealth, MachineBudget, MachineLimit, MachineGpu, MachinePressure } from "@klein-kit/protocol";
export { normalizeServerUrl } from "./url.js";
export { exchangePairCode, probeKleinPeer } from "./pair.js";
export type { ExchangePairCodeOptions } from "./pair.js";
export type {
  AttachOptions,
  ConnectOptions,
  ConnectionState,
  RemoteCreateAgentOptions,
  RemoteResumeSessionOptions,
  RemoteSession,
  RunWorkflowOptions,
  WebSocketInit,
  WebSocketLike,
} from "./client.js";
export type { RemoteWorkflowRun, WorkflowRpc } from "./workflow.js";
export { RemoteWorkflowMirror } from "./workflow.js";
export type { RemoteScreen, RemoteScreenClose } from "./remote-screen.js";
export type { RemoteTerminal, TerminalOutput } from "./terminal.js";
export { RemoteAgentSession } from "./session.js";
export type { SessionRpc } from "./session.js";
export { RemoteError, reconstructError } from "./errors.js";
export {
  DEFAULT_PORT,
  decodePairCode,
  encodePairCode,
  formatPairCode,
  isLoopbackHost,
  isTailscaleHost,
  isTailscaleIp,
  isTailscaleIpv4,
  parseRemoteComputer,
} from "@klein-kit/protocol";
export type { DecodedPairCode, HealthzInfo, InitialPrompt, PairExchangeResult, SessionHistory, WireAccount, WireAccounts } from "@klein-kit/protocol";
