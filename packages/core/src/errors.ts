import type { ProviderId } from "./types/provider.js";

export type KleinErrorCode =
  | "PROVIDER_NOT_INSTALLED"
  | "PROVIDER_NOT_AUTHENTICATED"
  | "CAPABILITY_UNSUPPORTED"
  | "SESSION_CLOSED"
  | "NO_TURN_TO_RETRY"
  | "TURN_FAILED"
  | "PROTOCOL_ERROR";

export class KleinError extends Error {
  readonly code: KleinErrorCode;
  readonly provider: ProviderId | undefined;

  constructor(code: KleinErrorCode, message: string, provider?: ProviderId, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.provider = provider;
  }
}

export class ProviderNotInstalledError extends KleinError {
  constructor(provider: ProviderId, detail?: string) {
    super(
      "PROVIDER_NOT_INSTALLED",
      `${provider} is not installed${detail ? `: ${detail}` : ""}`,
      provider,
    );
  }
}

export class ProviderNotAuthenticatedError extends KleinError {
  constructor(provider: ProviderId, detail?: string) {
    super(
      "PROVIDER_NOT_AUTHENTICATED",
      `${provider} is installed but not logged in${detail ? `: ${detail}` : ""}`,
      provider,
    );
  }
}

export class CapabilityUnsupportedError extends KleinError {
  constructor(provider: ProviderId, capability: string) {
    super("CAPABILITY_UNSUPPORTED", `${provider} does not support ${capability}`, provider);
  }
}

export class SessionClosedError extends KleinError {
  constructor(provider: ProviderId) {
    super("SESSION_CLOSED", "session is closed", provider);
  }
}

export class NoTurnToRetryError extends KleinError {
  constructor(provider: ProviderId) {
    super("NO_TURN_TO_RETRY", "no prior turn to retry", provider);
  }
}

export class TurnFailedError extends KleinError {
  constructor(provider: ProviderId, message: string, options?: ErrorOptions) {
    super("TURN_FAILED", message, provider, options);
  }
}

/** The backend said something the adapter could not handle. */
export class ProtocolError extends KleinError {
  readonly raw: unknown;

  constructor(provider: ProviderId, message: string, raw?: unknown) {
    super("PROTOCOL_ERROR", message, provider);
    this.raw = raw;
  }
}
