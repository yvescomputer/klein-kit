import type { RemoteErrorCode, WireError } from "@klein-kit/protocol";
import { KleinError } from "@klein-kit/core";

/** A request failure with an explicit wire code. */
export class OpError extends Error {
  readonly code: RemoteErrorCode;

  constructor(code: RemoteErrorCode, message: string) {
    super(message);
    this.name = "OpError";
    this.code = code;
  }
}

/** Translate any thrown value into the wire error payload. */
export function toWireError(error: unknown): WireError {
  if (error instanceof OpError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof KleinError) {
    const wire: WireError = { code: error.code, message: error.message };
    if (error.provider !== undefined) wire.provider = error.provider;
    if (error.code === "CAPABILITY_UNSUPPORTED") {
      // Message shape is "<provider> does not support <capability>".
      const match = /does not support (.+)$/.exec(error.message);
      if (match?.[1] !== undefined) wire.capability = match[1];
    }
    return wire;
  }
  return {
    code: "INTERNAL",
    message: error instanceof Error ? error.message : String(error),
  };
}
