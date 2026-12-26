import {
  CapabilityUnsupportedError,
  KleinError,
  NoTurnToRetryError,
  ProtocolError,
  ProviderNotAuthenticatedError,
  ProviderNotInstalledError,
  SessionClosedError,
  TurnFailedError,
} from "@klein-kit/core";
import type { RemoteErrorCode, WireError } from "@klein-kit/protocol";

/** Transport-level failure (or a wire error with no core equivalent). */
export class RemoteError extends Error {
  readonly code: RemoteErrorCode;

  constructor(code: RemoteErrorCode, message: string) {
    super(message);
    this.name = "RemoteError";
    this.code = code;
  }
}

export function connectionLost(detail: string): RemoteError {
  return new RemoteError("CONNECTION_LOST", detail);
}

/**
 * Turn what a socket reported when it failed to connect (`ws` error codes and
 * messages, or a TLS error on a pinned connection) into a sentence that says
 * what to check. A certificate the client can't trust comes back as
 * BAD_REQUEST, since retrying can't fix it; everything else is CONNECTION_LOST
 * and worth retrying.
 */
export function describeSocketFailure(
  failure: { code?: string; message: string },
  wsUrl: string,
  pinned: boolean,
): RemoteError {
  const { code = "", message } = failure;
  let where = wsUrl;
  let host = wsUrl;
  let secure = false;
  try {
    const parsed = new URL(wsUrl);
    host = parsed.hostname;
    where = parsed.host;
    secure = parsed.protocol === "wss:";
  } catch {
    // Keep the raw URL in the message.
  }
  const status = /Unexpected server response: (\d+)/.exec(message)?.[1];
  if (code === "ECONNREFUSED") {
    return connectionLost(`nothing is listening at ${where}; is klein serve running on that port?`);
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return connectionLost(`can't find ${host}; check the address`);
  }
  if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EHOSTDOWN") {
    return connectionLost(`can't reach ${where}; check the network or VPN`);
  }
  if (!pinned && secure && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(code)) {
    const reason = message.split(";")[0]?.trim() || "untrusted certificate";
    return new RemoteError(
      "BAD_REQUEST",
      `${where} has a certificate this computer doesn't trust (${reason}); add the fingerprint klein serve printed`,
    );
  }
  if (secure && (code === "EPROTO" || /wrong version number/i.test(message))) {
    return connectionLost(`${where} doesn't speak TLS; try ws:// instead of wss://`);
  }
  if (!secure && (code === "ECONNRESET" || /socket hang up/i.test(message))) {
    return connectionLost(`${where} hung up during the handshake; if it serves TLS, use wss://`);
  }
  if (status === "404") {
    return connectionLost(`${where} answered, but not as a klein server (HTTP 404); check the address`);
  }
  if (status !== undefined) {
    return connectionLost(`${where} turned the connection down (HTTP ${status})`);
  }
  return connectionLost(message);
}

/**
 * Rebuild the closest core error class from a wire error, so `instanceof`
 * checks written against @klein-kit/core keep working across the wire.
 */
export function reconstructError(wire: WireError): Error {
  const { code, message, provider, capability } = wire;
  if (provider !== undefined) {
    switch (code) {
      case "PROVIDER_NOT_INSTALLED":
        return new ProviderNotInstalledError(provider);
      case "PROVIDER_NOT_AUTHENTICATED":
        return new ProviderNotAuthenticatedError(provider);
      case "CAPABILITY_UNSUPPORTED":
        return new CapabilityUnsupportedError(provider, capability ?? "the requested capability");
      case "SESSION_CLOSED":
        return new SessionClosedError(provider);
      case "NO_TURN_TO_RETRY":
        return new NoTurnToRetryError(provider);
      case "TURN_FAILED":
        return new TurnFailedError(provider, message);
      case "PROTOCOL_ERROR":
        return new ProtocolError(provider, message);
      default:
        break;
    }
  }
  if (isKleinCode(code)) return new KleinError(code, message, provider);
  return new RemoteError(code, message);
}

function isKleinCode(code: RemoteErrorCode): code is InstanceType<typeof KleinError>["code"] {
  return (
    code === "PROVIDER_NOT_INSTALLED" ||
    code === "PROVIDER_NOT_AUTHENTICATED" ||
    code === "CAPABILITY_UNSUPPORTED" ||
    code === "SESSION_CLOSED" ||
    code === "NO_TURN_TO_RETRY" ||
    code === "TURN_FAILED" ||
    code === "PROTOCOL_ERROR"
  );
}
