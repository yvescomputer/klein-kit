import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Single-field modal, since Electron renderers have no window.prompt(). */
export function InputDialog({
  title,
  initial,
  confirmLabel,
  onSubmit,
  onClose,
}: {
  title: string;
  initial: string;
  confirmLabel: string;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <div className="overlay" onPointerDown={onClose}>
      <div
        className="dialog dialog-compact"
        onPointerDown={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="dialog-title">{title}</div>
        <input
          autoFocus
          className="field"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              onClose();
              onSubmit(value);
            } else if (event.key === "Escape") {
              onClose();
            }
          }}
        />
        <div className="dialog-actions">
          <button onClick={onClose}>Cancel</button>
          <button
            className="primary-button"
            onClick={() => {
              onClose();
              onSubmit(value);
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface MenuItem {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface MenuSwatch {
  color: string;
  selected: boolean;
  onSelect: () => void;
}

/** Flat context menu anchored at a click point, clamped to the window. */
export function ContextMenu({
  x,
  y,
  items,
  swatches,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  swatches?: MenuSwatch[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    setPosition({
      left: Math.min(x, window.innerWidth - width - 8),
      top: Math.min(y, window.innerHeight - height - 8),
    });
  }, [x, y]);

  useEffect(() => {
    const dismiss = (event: Event) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return (
    <div className="menu" ref={ref} role="menu" style={position}>
      {swatches && (
        <div className="menu-swatches">
          {swatches.map((swatch) => (
            <button
              aria-label={swatch.color}
              className="menu-swatch"
              data-selected={swatch.selected ? "true" : "false"}
              key={swatch.color}
              style={{ background: `var(--p-${swatch.color})` }}
              onClick={() => {
                onClose();
                swatch.onSelect();
              }}
            />
          ))}
        </div>
      )}
      {items.map((item, index) => (
        <button
          className="menu-item"
          data-danger={item.danger ? "true" : "false"}
          disabled={item.disabled ?? false}
          key={`${item.label}-${index}`}
          role="menuitem"
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
