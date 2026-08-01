import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Check, ChevronDown, Eye, Hand, PencilLine, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { PermissionMode } from "@klein-kit/core";

const MULTILINE_HEIGHT_THRESHOLD = 58;
const COMPACT_FIT_BUFFER = 32;

type ModeOption = { value: PermissionMode; icon: LucideIcon; label: string; blurb: string };

// Ordered least to most permissive; index 0 doubles as the safe fallback.
const MODES: [ModeOption, ...ModeOption[]] = [
  {
    value: "read-only",
    icon: Eye,
    label: "Just looking",
    blurb: "Reads and explores. Never touches a file.",
  },
  {
    value: "ask",
    icon: Hand,
    label: "Ask me first",
    blurb: "Checks in before every edit or command.",
  },
  {
    value: "accept-edits",
    icon: PencilLine,
    label: "Edit freely",
    blurb: "Writes files on its own, still asks before running things.",
  },
  {
    value: "full-auto",
    icon: Zap,
    label: "Full send",
    blurb: "Edits and runs commands without stopping to ask.",
  },
];

function ModeMenu({
  mode,
  onModeChange,
}: {
  mode: PermissionMode;
  onModeChange: (mode: PermissionMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const active = MODES.find((option) => option.value === mode) ?? MODES[0];
  const ActiveIcon = active.icon;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  return (
    <div className="mode-wrap" ref={wrapRef}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`Permission mode: ${active.label}`}
        className="mode-trigger"
        onClick={() => setOpen((current) => !current)}
      >
        <ActiveIcon size={13} strokeWidth={2} />
        <span>{active.label}</span>
        <ChevronDown className="mode-caret" size={12} />
      </button>
      {open && (
        <div className="mode-menu" role="listbox">
          {MODES.map((option) => {
            const Icon = option.icon;
            const selected = option.value === mode;
            return (
              <button
                aria-selected={selected}
                className="mode-option"
                data-selected={selected ? "true" : "false"}
                key={option.value}
                role="option"
                onClick={() => {
                  onModeChange(option.value);
                  setOpen(false);
                }}
              >
                <Icon className="mode-option-icon" size={15} strokeWidth={2} />
                <span className="mode-option-text">
                  <span className="mode-option-label">{option.label}</span>
                  <span className="mode-option-blurb">{option.blurb}</span>
                </span>
                {selected && <Check className="mode-option-check" size={14} strokeWidth={2.5} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function Composer({
  running,
  mode,
  onSend,
  onInterrupt,
  onModeChange,
}: {
  running: boolean;
  mode: PermissionMode;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  onModeChange: (mode: PermissionMode) => void;
}) {
  const [value, setValue] = useState("");
  const [multiline, setMultiline] = useState(false);
  const pearlRef = useRef<HTMLElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const leadingRef = useRef<HTMLDivElement>(null);
  const trailingRef = useRef<HTMLDivElement>(null);

  // Mirror the measured control-cluster widths into the compact-mode editor
  // insets, like shiori's pearl composer does.
  useLayoutEffect(() => {
    const pearl = pearlRef.current;
    if (!pearl) return;
    const sync = () => {
      pearl.style.setProperty(
        "--pearl-leading-inset",
        `${Math.ceil(leadingRef.current?.getBoundingClientRect().width ?? 0) + 4}px`,
      );
      pearl.style.setProperty(
        "--pearl-trailing-inset",
        `${Math.ceil(trailingRef.current?.getBoundingClientRect().width ?? 0) + 4}px`,
      );
    };
    sync();
    const observer = new ResizeObserver(sync);
    if (leadingRef.current) observer.observe(leadingRef.current);
    if (trailingRef.current) observer.observe(trailingRef.current);
    return () => observer.disconnect();
  }, []);

  const fitsCompactLine = useCallback((text: string): boolean => {
    if (text.includes("\n")) return false;
    const textarea = textareaRef.current;
    const pearl = pearlRef.current;
    if (!textarea || !pearl) return true;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return true;
    context.font = getComputedStyle(textarea).font;
    const leading = parseFloat(pearl.style.getPropertyValue("--pearl-leading-inset")) || 0;
    const trailing = parseFloat(pearl.style.getPropertyValue("--pearl-trailing-inset")) || 0;
    const available =
      (pearl.clientWidth || 0) - leading - trailing - COMPACT_FIT_BUFFER;
    return context.measureText(text).width <= available;
  }, []);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    const height = textarea.scrollHeight;
    textarea.style.height = `${Math.min(height, 240)}px`;
    setMultiline((current) =>
      current ? !fitsCompactLine(value) : height > MULTILINE_HEIGHT_THRESHOLD,
    );
  }, [value, fitsCompactLine]);

  const submit = () => {
    const text = value.trim();
    if (!text || running) return;
    setValue("");
    onSend(text);
  };

  return (
    <div className="composer-shell">
      <div className="composer-fade" />
      <div className="composer-content">
        <section className="pearl" data-multiline={multiline ? "true" : "false"} ref={pearlRef}>
          <div className="pearl-editor">
            <textarea
              autoFocus
              placeholder="What are we cooking today?"
              ref={textareaRef}
              rows={1}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          </div>
          <div className="pearl-controls">
            <div className="pearl-leading" ref={leadingRef}>
              <ModeMenu mode={mode} onModeChange={onModeChange} />
            </div>
            <div className="pearl-trailing" ref={trailingRef}>
              {running ? (
                <button aria-label="Stop" className="send-button" onClick={onInterrupt}>
                  <span className="stop-dot" />
                </button>
              ) : (
                <button
                  aria-label="Send"
                  className="send-button"
                  disabled={value.trim().length === 0}
                  onClick={submit}
                >
                  <ArrowUp size={18} strokeWidth={2.25} />
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
