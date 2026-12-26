import { describe, expect, it } from "vitest";
import { normalizeServerUrl } from "../src/url.js";

describe("normalizeServerUrl", () => {
  it("fills in klein serve's TLS scheme, its default port and the /ws path", () => {
    expect(normalizeServerUrl("100.91.1.2")).toBe("wss://100.91.1.2:12199/ws");
    expect(normalizeServerUrl(" localhost:9000 ")).toBe("wss://localhost:9000/ws");
    expect(normalizeServerUrl("ws://box.tail1234.ts.net")).toBe("ws://box.tail1234.ts.net:12199/ws");
    expect(normalizeServerUrl("[::1]")).toBe("wss://[::1]:12199/ws");
  });

  it("maps http(s) to ws(s), in any case, and keeps an explicit default port", () => {
    expect(normalizeServerUrl("HTTPS://host")).toBe("wss://host:12199/ws");
    expect(normalizeServerUrl("https://host:443")).toBe("wss://host:443/ws");
    expect(normalizeServerUrl("http://host:80/klein/ws")).toBe("ws://host:80/klein/ws");
  });

  it("is idempotent", () => {
    for (const raw of ["100.91.1.2", "wss://host:443", "ws://h:1/x?y=1"]) {
      const once = normalizeServerUrl(raw);
      expect(normalizeServerUrl(once)).toBe(once);
    }
  });

  it("rejects what can't be a server address", () => {
    expect(() => normalizeServerUrl("")).toThrow(/Enter/);
    expect(() => normalizeServerUrl("wss//host")).toThrow(/isn't a server address/);
    expect(() => normalizeServerUrl("ws:/host")).toThrow(/isn't a server address/);
    expect(() => normalizeServerUrl("ftp://host")).toThrow(/ws:\/\/ or wss:\/\//);
    expect(() => normalizeServerUrl("ws://")).toThrow(/isn't a server address/);
    expect(() => normalizeServerUrl("host name")).toThrow(/isn't a server address/);
  });
});
