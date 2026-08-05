import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { matchScore } from "./state.js";

export interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  swatch?: string;
  run: () => void;
}

export function CommandPalette({
  actions,
  onClose,
}: {
  actions: PaletteAction[];
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(() => {
    const scored = actions
      .map((action) => ({ action, value: matchScore(query, `${action.label} ${action.group}`) }))
      .filter((entry) => entry.value > 0);
    // Preserve the caller's order when nothing is typed; rank once it is.
    if (query) scored.sort((a, b) => b.value - a.value);
    return scored.slice(0, 40).map((entry) => entry.action);
  }, [actions, query]);

  useEffect(() => setCursor(0), [query]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[data-cursor="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [cursor, matches]);

  const run = (action: PaletteAction | undefined) => {
    if (!action) return;
    onClose();
    action.run();
  };

  let lastGroup = "";

  return (
    <div className="overlay" onPointerDown={onClose}>
      <div
        className="palette"
        onPointerDown={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="palette-input">
          <Search size={15} />
          <input
            autoFocus
            placeholder="Search chats, projects and commands…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setCursor((current) => Math.min(matches.length - 1, current + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setCursor((current) => Math.max(0, current - 1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                run(matches[cursor]);
              } else if (event.key === "Escape") {
                onClose();
              }
            }}
          />
        </div>
        <div className="palette-list" ref={listRef}>
          {matches.length === 0 && <div className="palette-empty">Nothing matches.</div>}
          {matches.map((action, index) => {
            const header = action.group !== lastGroup ? action.group : null;
            lastGroup = action.group;
            return (
              <div key={action.id}>
                {header && <div className="palette-group">{header}</div>}
                <button
                  className="palette-row"
                  data-cursor={index === cursor ? "true" : "false"}
                  onClick={() => run(action)}
                  onPointerEnter={() => setCursor(index)}
                >
                  {action.swatch !== undefined && (
                    <span
                      className="select-swatch"
                      style={{ background: `var(--p-${action.swatch})` }}
                    />
                  )}
                  <span className="palette-label">{action.label}</span>
                  {action.hint !== undefined && (
                    <span className="palette-hint">{action.hint}</span>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
