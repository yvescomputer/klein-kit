export { connect, KleinClient } from "./client.js";
export type {
  AttachOptions,
  ConnectOptions,
  ConnectionState,
  RemoteCreateAgentOptions,
  RemoteResumeSessionOptions,
  RemoteSession,
  RunWorkflowOptions,
  WebSocketLike,
} from "./client.js";
export type { RemoteWorkflowRun, WorkflowRpc } from "./workflow.js";
export { RemoteWorkflowMirror } from "./workflow.js";
export { RemoteAgentSession } from "./session.js";
export type { SessionRpc } from "./session.js";
export { RemoteError, reconstructError } from "./errors.js";
