import { useCallback, useMemo, useState } from "react";
import { Quote, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";

export interface MessageReferenceContextItem {
  id: string;
  kind: "message-reference";
  text: string;
}

export type ComposerContextItem = MessageReferenceContextItem;
export type ComposerContextDraft = Omit<ComposerContextItem, "id">;

interface ComposerContextDescriptor {
  icon: LucideIcon;
  getLabel: (item: ComposerContextItem) => string;
  serialize: (item: ComposerContextItem) => string;
  isDuplicate: (existing: ComposerContextItem, candidate: ComposerContextItem) => boolean;
}

const CONTEXT_DESCRIPTORS: Record<ComposerContextItem["kind"], ComposerContextDescriptor> = {
  "message-reference": {
    icon: Quote,
    getLabel: (item) => item.text,
    serialize: (item) =>
      item.text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n"),
    isDuplicate: (existing, candidate) => existing.text === candidate.text,
  },
};

function descriptorFor(item: ComposerContextItem): ComposerContextDescriptor {
  return CONTEXT_DESCRIPTORS[item.kind];
}

function nextContextId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `context-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export interface ComposerContextApi {
  items: ComposerContextItem[];
  addItem: (draft: ComposerContextDraft) => void;
  removeItem: (id: string) => void;
  clearItems: () => void;
}

/** Per-chat context that is rendered structurally, then serialized only when sent. */
export function useComposerContext(): ComposerContextApi {
  const [items, setItems] = useState<ComposerContextItem[]>([]);

  const addItem = useCallback((draft: ComposerContextDraft) => {
    const text = draft.text.trim();
    if (!text) return;
    setItems((current) => {
      const candidate: ComposerContextItem = {
        id: nextContextId(),
        kind: "message-reference",
        text,
      };
      const descriptor = descriptorFor(candidate);
      return current.some((item) => descriptor.isDuplicate(item, candidate))
        ? current
        : [...current, candidate];
    });
  }, []);

  const removeItem = useCallback((id: string) => {
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);

  const clearItems = useCallback(() => setItems([]), []);

  return useMemo(
    () => ({ items, addItem, removeItem, clearItems }),
    [items, addItem, removeItem, clearItems],
  );
}

/** Converts the pretty context stack into the plain quoted text agents receive. */
export function buildComposerPayload(
  items: readonly ComposerContextItem[],
  input: string,
): string {
  const context = items.map((item) => descriptorFor(item).serialize(item)).join("\n\n");
  const prompt = input.trim();
  return context && prompt ? `${context}\n\n${prompt}` : context || prompt;
}

export function ComposerContextStack({
  items,
  onRemove,
}: {
  items: readonly ComposerContextItem[];
  onRemove: (id: string) => void;
}) {
  if (items.length === 0) return null;

  return (
    <div className="composer-context-stack">
      {items.map((item) => {
        const descriptor = descriptorFor(item);
        const Icon = descriptor.icon;
        return (
          <div className="composer-context-row" key={item.id}>
            <Icon size={14} strokeWidth={2} />
            <span title={descriptor.getLabel(item)}>{descriptor.getLabel(item)}</span>
            <button
              aria-label="Remove reference"
              className="composer-context-remove"
              onClick={() => onRemove(item.id)}
              title="Remove reference"
              type="button"
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
