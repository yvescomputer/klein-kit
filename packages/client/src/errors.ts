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
