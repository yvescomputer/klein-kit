import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Check, ChevronDown, Eye, Hand, PencilLine, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ModelInfo, PermissionMode, ProviderId } from "@klein-kit/core";
import { BrandIcon, modelBrand } from "./brand-icons.js";
import {
  buildComposerPayload,
  ComposerContextStack,
  type ComposerContextItem,
} from "./composer-context.js";
import { useDismiss } from "./hooks.js";
import { formatModelName } from "./state.js";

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

  useDismiss(open, wrapRef, useCallback(() => setOpen(false), []));

  return (
    <div className="mode-wrap" ref={wrapRef}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`Permission mode: ${active.label}`}
        className="mode-trigger mode-trigger-icon-only"
        onClick={() => setOpen((current) => !current)}
        title={active.label}
      >
        <ActiveIcon size={13} strokeWidth={2} />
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

function ModelMenu({
  provider,
  model,
  models,
  discoveryError,
  onModelChange,
}: {
  provider: ProviderId;
  model: string | null;
  models: readonly ModelInfo[] | null;
  discoveryError: string | undefined;
  onModelChange: (model: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);

  useDismiss(open, wrapRef, useCallback(() => setOpen(false), []));

  const choose = (next: string) => {
    onModelChange(next);
    setCustom("");
    setOpen(false);
  };
  const query = custom.trim().toLowerCase();
  const visibleModels = models?.filter((option) =>
    option.hidden !== true
      && (!query
        || option.id.toLowerCase().includes(query)
        || option.displayName.toLowerCase().includes(query)),
  );

  return (
    <div className="mode-wrap" ref={wrapRef}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={`Model: ${model ?? "provider default"}`}
        className="mode-trigger"
        onClick={() => setOpen((current) => !current)}
        title={model ?? undefined}
      >
        <BrandIcon brand={modelBrand(provider, model)} size={13} />
        <span className="model-trigger-label">
          {model === null ? "Model" : formatModelName(model)}
        </span>
        <ChevronDown className="mode-caret" size={12} />
      </button>
      {open && (
        <div className="mode-menu model-menu" role="listbox">
          <div className="model-options">
            {visibleModels?.map((option) => {
              const selected = option.id === model;
              return (
                <button
                  aria-selected={selected}
                  className="mode-option"
                  data-selected={selected ? "true" : "false"}
                  key={option.id}
                  role="option"
                  onClick={() => choose(option.id)}
                  title={option.description ?? option.id}
                >
                  <BrandIcon
                    brand={modelBrand(provider, option.id)}
                    className="mode-option-icon"
                    size={15}
                  />
                  <span className="mode-option-text">
                    <span className="mode-option-label">
                      {option.displayName === option.id
                        ? formatModelName(option.id)
                        : option.displayName}
                    </span>
                  </span>
                  {selected && <Check className="mode-option-check" size={14} strokeWidth={2.5} />}
                </button>
              );
            })}
            {models === null && <div className="model-menu-status">Loading models…</div>}
            {models?.length === 0 && (
              <div className="model-menu-status" title={discoveryError}>
                {discoveryError ? "Models unavailable" : "No models reported"}
              </div>
            )}
            {models !== null && models.length > 0 && visibleModels?.length === 0 && (
              <div className="model-menu-status">No matching models</div>
            )}
          </div>
          <input
            className="model-input"
            placeholder="Custom model id…"
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && custom.trim()) choose(custom.trim());
            }}
          />
        </div>
      )}
    </div>
  );
}

export function Composer({
  running,
  mode,
  provider,
  model,
  models,
  modelDiscoveryError,
  modelChangeSupported,
  disabled,
  focused,
  focusRequest,
  contextItems,
  onSend,
  onClearContext,
  onRemoveContext,
  onHeightChange,
  onInterrupt,
  onModeChange,
  onModelChange,
}: {
  running: boolean;
  mode: PermissionMode;
  provider: ProviderId;
  model: string | null;
  models: readonly ModelInfo[] | null;
  modelDiscoveryError: string | undefined;
  modelChangeSupported: boolean;
  /** No live session behind this composer: input is inert. */
  disabled: boolean;
  /** Take focus — set on the active tab only, so every pane doesn't fight for it. */
  focused: boolean;
  /** Incremented when an outside action, such as Reference, should return focus here. */
  focusRequest: number;
  contextItems: readonly ComposerContextItem[];
  onSend: (text: string) => void;
  onClearContext: () => void;
  onRemoveContext: (id: string) => void;
  onHeightChange: (height: number) => void;
  onInterrupt: () => void;
  onModeChange: (mode: PermissionMode) => void;
  onModelChange: (model: string) => void;
}) {
  const [value, setValue] = useState("");
  const [multiline, setMultiline] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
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

  useLayoutEffect(() => {
    if (focused) textareaRef.current?.focus();
  }, [focused, focusRequest]);

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const sync = () => onHeightChange(Math.ceil(shell.getBoundingClientRect().height));
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [onHeightChange]);

  const submit = () => {
    const text = buildComposerPayload(contextItems, value);
    if (!text || running || disabled) return;
    setValue("");
    onClearContext();
    onSend(text);
  };

  return (
    <div className="composer-shell" ref={shellRef}>
      <div className="composer-fade" />
      <div className="composer-content">
        <ComposerContextStack items={contextItems} onRemove={onRemoveContext} />
        <section
          className="pearl"
          data-context={contextItems.length > 0 ? "true" : "false"}
          data-disabled={disabled ? "true" : "false"}
          data-multiline={multiline ? "true" : "false"}
          ref={pearlRef}
        >
          <div className="pearl-editor">
            <textarea
              disabled={disabled}
              placeholder={disabled ? "No live session" : "What are we cooking today?"}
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
              {modelChangeSupported && (
                <ModelMenu
                  discoveryError={modelDiscoveryError}
                  model={model}
                  models={models}
                  provider={provider}
                  onModelChange={onModelChange}
                />
              )}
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
                  disabled={disabled || (value.trim().length === 0 && contextItems.length === 0)}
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
