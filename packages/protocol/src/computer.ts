/**
 * The desktop application can offer its own Computer tools to a paired peer.
 * Sessions are scoped to one authenticated socket. They are never resumed,
 * replayed or shared with a second connection.
 */
export interface PairedComputerOps {
  "computer.describe": {
    params: Record<string, never>;
    result: { enabled: boolean; platform?: "linux" | "macos" | "browser" };
  };
  "computer.open": {
    params: { channel: string; readOnly: boolean };
    result: { readOnly: boolean };
  };
  "computer.call": {
    params: { channel: string; tool: string; args: Record<string, unknown> };
    result: {
      content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
      isError?: boolean;
    };
  };
  "computer.activity": {
    params: { channel: string };
    result: { active: boolean; waiting?: boolean; desktop?: boolean };
  };
  "computer.view": {
    params: { channel: string; viewer: string; action: "begin" | "frame" | "end" };
    result: { state: "active" | "hidden" | "ended" | "denied" | "missing"; image?: string };
  };
  "computer.release": {
    params: { channel: string };
    result: Record<string, never>;
  };
}
