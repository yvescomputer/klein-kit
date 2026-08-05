import { useEffect, useMemo, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import {
  Blocks,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  Copy,
  FilePen,
  FileText,
  Globe,
  Loader2,
  Quote,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { ToolKind } from "@klein-kit/core";
import type { TimelineItem } from "./timeline.js";

marked.setOptions({ gfm: true, breaks: false });

export function Markdown({ text }: { text: string }) {
  const html = useMemo(
    () => DOMPurify.sanitize(marked.parse(text, { async: false })),
    [text],
  );
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    return copied;
  }
}

export function Message({
  role,
  text,
  streaming = false,
  onReference,
}: {
  role: "user" | "assistant";
  text: string;
  streaming?: boolean;
  onReference: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current);
    },
    [],
  );

  const copy = async () => {
    if (!(await copyToClipboard(text))) return;
    setCopied(true);
    if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="message-row" data-role={role}>
      {role === "user" ? (
        <div className="msg-user">{text}</div>
      ) : (
        <div className={`msg-assistant${streaming ? " streaming" : ""}`}>
          <Markdown text={text} />
        </div>
      )}
      <div className="message-actions" role="group" aria-label="Message actions">
        <button
          aria-label={copied ? "Copied" : "Copy message"}
          className="message-action"
          data-copied={copied ? "true" : "false"}
          onClick={() => void copy()}
          title={copied ? "Copied" : "Copy"}
          type="button"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
        <button
          aria-label="Reference message"
          className="message-action"
          onClick={() => onReference(text)}
          title="Reference"
          type="button"
        >
          <Quote size={12} />
          <span>Reference</span>
        </button>
      </div>
    </div>
  );
}

export function Reasoning({ item }: { item: Extract<TimelineItem, { kind: "reasoning" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="reasoning">
      <button className="reasoning-toggle" onClick={() => setOpen((value) => !value)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className={item.streaming ? "shimmer" : undefined}>
          {item.streaming ? "Thinking…" : "Thought"}
        </span>
      </button>
      {open && <div className="reasoning-body">{item.text}</div>}
    </div>
  );
}

const TOOL_ICONS: Record<ToolKind, typeof Terminal> = {
  shell: Terminal,
  file_read: FileText,
  file_edit: FilePen,
  search: Search,
  web: Globe,
  mcp: Blocks,
  task: Bot,
  other: Wrench,
};

function toolSubtitle(item: Extract<TimelineItem, { kind: "tool" }>): string {
  if (item.title) return item.title;
  if (typeof item.input === "string") return item.input;
  if (item.input && typeof item.input === "object") {
    const input = item.input as Record<string, unknown>;
    for (const key of ["command", "cmd", "path", "file_path", "pattern", "query", "url"]) {
      const value = input[key];
      if (typeof value === "string" && value) return value;
      if (Array.isArray(value)) return value.join(" ");
    }
  }
  return "";
}

export function ToolCall({ item }: { item: Extract<TimelineItem, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const Icon = TOOL_ICONS[item.toolKind] ?? Wrench;
  const detail =
    item.output ||
    (item.input !== undefined && item.input !== null ? JSON.stringify(item.input, null, 2) : "");
  return (
    <div className="tool">
      <button className="tool-row" onClick={() => setOpen((value) => !value)}>
        <Icon size={13} />
        <span className={`tool-name${item.status === "running" ? " shimmer" : ""}`}>
          {item.name}
        </span>
        <span className="tool-title">{toolSubtitle(item)}</span>
        <span className="tool-status" data-status={item.status}>
          {item.status === "running" && <Loader2 size={12} className="spin" />}
          {item.status === "success" && <Check size={12} />}
          {item.status === "error" && <X size={12} />}
        </span>
      </button>
      {open && detail && <div className="tool-detail">{truncate(detail, 4000)}</div>}
    </div>
  );
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}

export function Subagent({ item }: { item: Extract<TimelineItem, { kind: "subagent" }> }) {
  const duration =
    item.endedAt !== undefined ? `${((item.endedAt - item.startedAt) / 1000).toFixed(1)}s` : null;
  return (
    <div className="subagent">
      <div className="subagent-head">
        <Bot size={14} />
        <span className={item.status === "running" ? "shimmer" : undefined}>
          {item.name ?? "Subagent"}
        </span>
        <span className="subagent-badge">{item.native ? "native" : "emulated"}</span>
        <span className="subagent-meta">
          {item.status === "running" ? (
            <Loader2 size={12} className="spin" />
          ) : (
            duration ?? item.status
          )}
        </span>
      </div>
      {item.task && <div className="subagent-task">{item.task}</div>}
    </div>
  );
}

export function Plan({ item }: { item: Extract<TimelineItem, { kind: "plan" }> }) {
  return (
    <div className="plan">
      {item.steps.map((step, index) => (
        <div className="plan-step" data-status={step.status} key={index}>
          {step.status === "completed" ? (
            <Check size={12} />
          ) : step.status === "in_progress" ? (
            <CircleDot size={12} />
          ) : (
            <Circle size={12} />
          )}
          <span>{step.text}</span>
        </div>
      ))}
    </div>
  );
}

export function Permission({
  item,
  onRespond,
}: {
  item: Extract<TimelineItem, { kind: "permission" }>;
  onRespond: (requestId: string, allow: boolean) => void;
}) {
  const { request } = item;
  return (
    <div className="permission">
      <div className="permission-title">{request.title}</div>
      {request.command && <div className="permission-command">{request.command}</div>}
      {request.changes && request.changes.length > 0 && (
        <div className="permission-command">
          {request.changes.map((change) => `${change.kind}  ${change.path}`).join("\n")}
        </div>
      )}
      {item.resolved === undefined ? (
        <div className="permission-actions">
          <button className="primary" onClick={() => onRespond(request.id, true)}>
            Allow
          </button>
          <button onClick={() => onRespond(request.id, false)}>Deny</button>
        </div>
      ) : (
        <div className="permission-resolved">
          {item.resolved === "allow" ? "Allowed" : "Denied"}
        </div>
      )}
    </div>
  );
}

export function Notice({ item }: { item: Extract<TimelineItem, { kind: "notice" }> }) {
  return (
    <div className="notice" data-level={item.level}>
      {item.message}
    </div>
  );
}
