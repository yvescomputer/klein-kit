import {
  DEFAULT_PORT,
  PAIR_EXCHANGE_PATH,
  decodePairCode,
} from "@klein-kit/protocol";
import type { HealthzInfo, PairExchangeResult } from "@klein-kit/protocol";
import type { TLSSocket } from "node:tls";

export interface ExchangePairCodeOptions {
  /** Override the target IP (strictly for local loopback testing). */
  hostOverride?: string;
  /** Use plain HTTP instead of HTTPS (strictly for --no-tls testing). */
  insecure?: boolean;
  /** Request timeout in ms. Default 8000. */
  timeoutMs?: number;
}

function normalizeFp(value: string): string {
  return value.replace(/[:\s]/g, "").toLowerCase();
}

/**
 * Exchange a short Tailscale Pair Code (`XXXXX-XXXXX` or `XXXXX-XXXX-XXXX`)
 * directly with the host computer over Tailscale HTTPS for permanent
 * credentials (`{ name, url, token, fingerprint }`), verifying the TLS leaf
 * certificate fingerprint against the actual socket.
 */
export async function exchangePairCode(
  rawCode: string,
  options: ExchangePairCodeOptions = {},
): Promise<PairExchangeResult> {
  const decoded = decodePairCode(rawCode);
  if (decoded === undefined) {
    throw new Error("That pair code isn't valid. Check the letters and numbers and try again.");
  }
  const host = options.hostOverride ?? decoded.ip;
  const port = decoded.port;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const payload = JSON.stringify({ secret: decoded.secret });

  const mod = options.insecure ? await import("node:http") : await import("node:https");

  return new Promise<PairExchangeResult>((resolve, reject) => {
    let settled = false;
    let capturedFp: string | undefined;
    const capturePeerFp = (socket: unknown): void => {
      if (options.insecure || capturedFp !== undefined || socket === null || socket === undefined) return;
      const peerFp = (socket as Partial<TLSSocket>).getPeerCertificate?.()?.fingerprint256;
      if (typeof peerFp === "string" && peerFp.length > 0) capturedFp = normalizeFp(peerFp);
    };
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    const req = mod.request(
      {
        host,
        port,
        path: PAIR_EXCHANGE_PATH,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
        ...(!options.insecure ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        // Capture peer certificate immediately while res.socket is still attached
        // (Node detaches res.socket -> null before emitting "end").
        capturePeerFp(res.socket);
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // handled below
          }
          if (res.statusCode !== 200) {
            const msg = typeof body["error"] === "string"
              ? body["error"]
              : res.statusCode === 401
                ? "Invalid or expired pair code."
                : res.statusCode === 429
                  ? "Too many attempts. Wait a few minutes or generate a fresh code."
                  : `Pairing failed (HTTP ${res.statusCode ?? 0}).`;
            done(() => reject(new Error(msg)));
            return;
          }
          const name = typeof body["name"] === "string" && body["name"] ? body["name"] : host;
          const url = typeof body["url"] === "string" ? body["url"] : "";
          const token = typeof body["token"] === "string" ? body["token"] : "";
          const reportedFp = typeof body["fingerprint"] === "string" ? normalizeFp(body["fingerprint"]) : undefined;
          if (!url || !token) {
            done(() => reject(new Error("The computer returned an incomplete pairing response.")));
            return;
          }
          let fingerprint = reportedFp;
          if (!options.insecure) {
            capturePeerFp(res.socket);
            const actualFp = capturedFp;
            if (actualFp !== undefined && reportedFp !== undefined && actualFp !== reportedFp) {
              done(() => reject(new Error("TLS certificate fingerprint mismatch during pair exchange.")));
              return;
            }
            fingerprint = actualFp ?? reportedFp;
          }
          done(() => resolve({ name, url, token, ...(fingerprint !== undefined ? { fingerprint } : {}) }));
        });
      },
    );

    req.on("socket", (socket) => {
      socket.setNoDelay?.(true);
      if (!options.insecure) {
        capturePeerFp(socket);
        socket.once("secureConnect", () => capturePeerFp(socket));
      }
    });
    req.on("timeout", () => {
      req.destroy(new Error(`Timed out reaching ${host} over Tailscale. Make sure Tailscale and Klein are running on both computers.`));
    });
    req.on("error", (error: Error & { code?: string }) => {
      const code = error.code;
      const message =
        code === "ECONNREFUSED"
          ? `Can't connect to ${host}:${port}. Make sure Remote Access is turned on in Klein on that computer.`
          : code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH"
            ? `Can't reach ${host}. Make sure both computers are connected to the same Tailscale network.`
            : error.message;
      done(() => reject(new Error(message)));
    });
    req.write(payload);
    req.end();
  });
}

/**
 * Fast presence probe (`GET https://<ip>:<port>/healthz`) for discovering which
 * online Tailscale peers are currently running a Klein Remote server.
 */
export async function probeKleinPeer(
  ip: string,
  port = DEFAULT_PORT,
  timeoutMs = 800,
): Promise<HealthzInfo | undefined> {
  const https = await import("node:https");
  return new Promise<HealthzInfo | undefined>((resolve) => {
    let settled = false;
    const finish = (value: HealthzInfo | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = https.request(
      {
        host: ip,
        port,
        path: "/healthz",
        method: "GET",
        timeout: timeoutMs,
        rejectUnauthorized: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HealthzInfo;
            finish(parsed?.name === "klein-kit-server" ? parsed : undefined);
          } catch {
            finish(undefined);
          }
        });
      },
    );
    req.on("socket", (socket) => socket.setNoDelay?.(true));
    req.on("timeout", () => {
      req.destroy();
      finish(undefined);
    });
    req.on("error", () => finish(undefined));
    req.end();
  });
}
