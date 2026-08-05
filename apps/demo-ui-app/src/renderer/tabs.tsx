import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Loader2, Plus, X } from "lucide-react";
import type { ProviderId } from "@klein-kit/core";
import type { Project } from "../shared/ipc.js";
import { BrandIcon, PROVIDER_BRANDS } from "./brand-icons.js";
import { groupTabs, PROVIDER_LABELS, type Tab, type TabGroup, type TabStatus } from "./state.js";

const DRAG_THRESHOLD_PX = 5;
const SETTLE_MS = 220;
const COLLAPSE_MS = 220;
const COLLAPSE_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** Tab width below which the title stops earning its space. */
const TINY_PX = 74;
/** Must match .tab in styles.css: the width a tab wants, and the least it takes. */
const TAB_WIDTH = 188;
const TAB_MIN = 46;
const ROW_PADDING = 18;

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Slide a group's tabs out of (or back into) their track, the group's width
 * following along. Both end widths are read off the live element by flipping
 * the attribute and measuring — the stylesheet already knows them, and a
 * measured pixel value is the only thing that animates evenly: the track's
 * declared basis can be four times its rendered width once tabs are crowded,
 * and an ease over that range spends the whole visible travel in a few frames.
 */
function animateGroup(group: HTMLElement, collapsing: boolean): void {
  // The used size of the tab track in a given state. Reading the track rather
  // than the row's box matters: the row keeps its padding until its own
  // transition runs, so measuring the box would land the animation on 18px of
  // dead space instead of shut.
  const track = (state: boolean): number => {
    group.dataset["collapsed"] = state ? "true" : "false";
    const tracks = getComputedStyle(group).gridTemplateColumns.split(/\s+/);
    return Number.parseFloat(tracks[tracks.length - 1] ?? "0") || 0;
  };
  const from = track(!collapsing);
  const to = track(collapsing);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    group.removeEventListener("transitionend", settle);
    group.style.transition = "";
    group.style.gridTemplateColumns = "";
  };
  function settle(event: TransitionEvent): void {
    if (event.target !== group || event.propertyName !== "grid-template-columns") return;
    // Hand sizing back to the stylesheet, so the track keeps shrinking as tabs
    // are added and stays shut on its own while collapsed.
    clear();
  }

  if (reducedMotion() || from === to) {
    clear();
    return;
  }
  group.style.transition = "none";
  group.style.gridTemplateColumns = `auto ${from}px`;
  void group.offsetWidth; // Commit the start frame before the transition is armed.
  group.style.transition = `grid-template-columns ${COLLAPSE_MS}ms ${COLLAPSE_EASE}`;
  group.style.gridTemplateColumns = `auto ${to}px`;
  group.addEventListener("transitionend", settle);
  // An interrupted transition never fires transitionend, and the inline track
  // would then outlive the animation and pin the group at a stale width.
  timer = setTimeout(clear, COLLAPSE_MS + 80);
}

interface DragState {
  tabId: string;
  ids: string[];
  from: number;
  to: number;
  dx: number;
  width: number;
}

/** The post-drop hop from where the finger left the tab to its new slot. */
interface SettleState {
  tabId: string;
  dx: number;
}

export interface TabMenuTarget {
  tabId: string;
  x: number;
  y: number;
}

export function TabStrip({
  tabs,
  projects,
  activeTabId,
  collapsed,
  onActivate,
  onClose,
  onNewTab,
  onReorder,
  onToggleCollapse,
  onTabMenu,
  onProjectMenu,
}: {
  tabs: Tab[];
  projects: Project[];
  activeTabId: string | undefined;
  collapsed: ReadonlySet<string>;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onNewTab: (projectId?: string) => void;
  onReorder: (tabId: string, to: number) => void;
  onToggleCollapse: (projectId: string) => void;
  onTabMenu: (target: TabMenuTarget) => void;
  onProjectMenu: (target: { projectId: string; x: number; y: number }) => void;
}) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const [settle, setSettle] = useState<SettleState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const releaseRef = useRef<(() => void) | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLDivElement>());
  const wasCollapsed = useRef<ReadonlySet<string>>(collapsed);
  const groups = groupTabs(tabs);
  // Read by beginDrag, which is stable so memoized tabs don't re-render.
  const groupsRef = useRef<TabGroup[]>(groups);
  groupsRef.current = groups;

  const beginDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, tabId: string) => {
      const group = groupsRef.current.find((entry) =>
        entry.tabs.some((tab) => tab.id === tabId),
      );
      if (!group || group.tabs.length < 2) return;
      const ids = group.tabs.map((tab) => tab.id);
      const from = ids.indexOf(tabId);
      const width = event.currentTarget.getBoundingClientRect().width;
      const startX = event.clientX;
      if (from < 0 || width === 0) return;

      const move = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        if (!dragRef.current && Math.abs(dx) < DRAG_THRESHOLD_PX) return;
        const to = Math.max(0, Math.min(ids.length - 1, from + Math.round(dx / width)));
        const next: DragState = { tabId, ids, from, to, dx, width };
        dragRef.current = next;
        setDrag(next);
      };
      const end = () => {
        release();
        const state = dragRef.current;
        dragRef.current = null;
        setDrag(null);
        if (!state || state.to === state.from) return;
        // Hand the tab to its new slot from where the pointer left it, so the
        // drop eases into place instead of snapping.
        setSettle({ tabId, dx: state.dx - (state.to - state.from) * state.width });
        onReorder(tabId, state.to);
      };
      const cancel = () => {
        release();
        dragRef.current = null;
        setDrag(null);
      };
      const release = () => {
        releaseRef.current = null;
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", end);
        document.removeEventListener("pointercancel", cancel);
      };

      releaseRef.current = cancel;
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", end);
      document.addEventListener("pointercancel", cancel);
    },
    [onReorder],
  );

  // A drag that outlives the strip (tab closed, window blurred) would otherwise
  // leave listeners behind and freeze the tab mid-flight.
  useEffect(() => {
    const abort = () => releaseRef.current?.();
    window.addEventListener("blur", abort);
    return () => {
      window.removeEventListener("blur", abort);
      releaseRef.current?.();
    };
  }, []);

  // Second frame of the drop: the offset above was applied without a
  // transition, this one animates it back to zero.
  useLayoutEffect(() => {
    if (!settle) return;
    if (settle.dx === 0) {
      const timer = setTimeout(() => setSettle(null), SETTLE_MS);
      return () => clearTimeout(timer);
    }
    const frame = requestAnimationFrame(() =>
      setSettle((current) => (current ? { tabId: current.tabId, dx: 0 } : null)),
    );
    return () => cancelAnimationFrame(frame);
  }, [settle]);

  useLayoutEffect(() => {
    const before = wasCollapsed.current;
    wasCollapsed.current = collapsed;
    for (const [projectId, row] of rows.current) {
      const now = collapsed.has(projectId);
      // Not a toggle: the stylesheet already holds a collapsed group shut.
      if (before.has(projectId) === now) continue;
      const group = row.parentElement;
      if (group) animateGroup(group, now);
    }
  }, [collapsed]);

  /**
   * Bucket each group by how much room its tabs got, so the title can bow out
   * before it starts colliding. Observing the rows rather than the strip
   * catches every cause — window resize, tab added, collapse animation
   * settling — without any of them having to remember to ask.
   */
  useEffect(() => {
    const measure = () => {
      for (const row of rows.current.values()) {
        const group = row.parentElement;
        if (!group || group.dataset["collapsed"] === "true") continue;
        const width = row.querySelector(".tab")?.getBoundingClientRect().width ?? 0;
        if (width === 0) continue;
        group.dataset["size"] = width < TINY_PX ? "tiny" : "wide";
      }
    };
    // Once the strip is saturated an added tab changes the tabs' widths but not
    // the row's, so the observer alone would never hear about it.
    const frame = requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
    for (const row of rows.current.values()) observer.observe(row);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [tabs.length]);

  // Keep the active tab reachable when the strip has scrolled.
  useEffect(() => {
    if (activeTabId === undefined) return;
    stripRef.current
      ?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeTabId)}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }, [activeTabId]);

  const offsetFor = (id: string, index: number): number => {
    if (settle?.tabId === id) return settle.dx;
    if (!drag) return 0;
    if (drag.ids[index] === drag.tabId) return drag.dx;
    if (drag.from < drag.to && index > drag.from && index <= drag.to) return -drag.width;
    if (drag.to < drag.from && index >= drag.to && index < drag.from) return drag.width;
    return 0;
  };

  return (
    <div className="strip">
      <div
        className="strip-tabs"
        ref={stripRef}
        onWheel={(event) => {
          // Trackpads report a vertical delta over a horizontal strip.
          const element = event.currentTarget;
          if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
            element.scrollLeft += event.deltaY;
          }
        }}
      >
        {groups.map((group) => {
          const project = projects.find((entry) => entry.id === group.projectId);
          const isCollapsed = collapsed.has(group.projectId);
          return (
            <div
              className="tab-group"
              data-collapsed={isCollapsed ? "true" : "false"}
              key={`${group.projectId}-${group.offset}`}
              style={{
                ["--project" as string]: `var(--p-${project?.color ?? "slate"})`,
                ["--row-basis" as string]: `${group.tabs.length * TAB_WIDTH + ROW_PADDING}px`,
                ["--row-min" as string]: `${group.tabs.length * TAB_MIN + ROW_PADDING}px`,
              }}
            >
              <button
                aria-expanded={!isCollapsed}
                className="group-chip"
                onClick={() => onToggleCollapse(group.projectId)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onProjectMenu({
                    projectId: group.projectId,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
                title={project?.path ?? "Project"}
              >
                <ChevronRight className="group-caret" size={11} strokeWidth={2.5} />
                <span className="group-name">{project?.name ?? "Project"}</span>
                {/* Only worth saying while the tabs it counts are out of sight. */}
                {isCollapsed && <span className="group-count">{group.tabs.length}</span>}
              </button>
              <div
                aria-hidden={isCollapsed}
                className="group-tabs"
                ref={(element) => {
                  if (element) rows.current.set(group.projectId, element);
                  else rows.current.delete(group.projectId);
                }}
              >
                {group.tabs.map((tab, index) => (
                  <TabButton
                    active={tab.id === activeTabId}
                    id={tab.id}
                    instant={drag?.tabId === tab.id || (settle?.tabId === tab.id && settle.dx !== 0)}
                    key={tab.id}
                    offset={offsetFor(tab.id, index)}
                    provider={tab.provider}
                    running={tab.running}
                    status={tab.status}
                    title={tab.title}
                    unread={tab.unread}
                    onActivate={onActivate}
                    onClose={onClose}
                    onDragStart={beginDrag}
                    onMenu={onTabMenu}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <button
        aria-label="New chat"
        className="strip-new"
        onClick={() => onNewTab()}
        title="New chat  ⌘T"
      >
        <Plus size={15} strokeWidth={2} />
      </button>
    </div>
  );
}

/**
 * Memoized on the fields it paints: a streaming turn re-renders the whole app
 * many times a second, and only the tab whose title or spinner changed should
 * follow it.
 */
const TabButton = memo(function TabButton({
  id,
  title,
  status,
  provider,
  running,
  unread,
  active,
  instant,
  offset,
  onActivate,
  onClose,
  onMenu,
  onDragStart,
}: {
  id: string;
  title: string;
  status: TabStatus;
  provider: ProviderId | undefined;
  running: boolean;
  unread: boolean;
  active: boolean;
  /** Skip the transform transition — mid-drag, and for the drop's first frame. */
  instant: boolean;
  offset: number;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onMenu: (target: TabMenuTarget) => void;
  onDragStart: (event: React.PointerEvent<HTMLDivElement>, tabId: string) => void;
}) {
  return (
    <div
      className="tab"
      data-active={active ? "true" : "false"}
      data-instant={instant ? "true" : "false"}
      data-tab-id={id}
      role="tab"
      aria-selected={active}
      style={offset === 0 ? undefined : { transform: `translateX(${offset}px)` }}
      title={provider ? `${title} — ${PROVIDER_LABELS[provider]}` : title}
      onPointerDown={(event) => {
        // Only the primary button selects and drags: a right-click opens the
        // menu without switching tabs, and a middle-click closes without
        // waking a cold session first.
        if (event.button !== 0) return;
        onActivate(id);
        onDragStart(event, id);
      }}
      onAuxClick={(event) => {
        if (event.button === 1) onClose(id);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ tabId: id, x: event.clientX, y: event.clientY });
      }}
    >
      {/* The mark doubles as the close button: hovering the tab swaps the
          provider glyph for an x, so a close target never costs the title its
          space on the other side. */}
      <span className="tab-mark" data-status={status}>
        <span className="tab-mark-icon">
          {running ? (
            <Loader2 className="spin" size={13} />
          ) : provider ? (
            <BrandIcon brand={PROVIDER_BRANDS[provider]} size={13} />
          ) : (
            <Plus size={12} strokeWidth={2.4} />
          )}
        </span>
        <button
          aria-label="Close tab"
          className="tab-close"
          tabIndex={-1}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onClose(id);
          }}
        >
          <X size={12} strokeWidth={2.4} />
        </button>
        {unread && !running && <span className="tab-unread" />}
      </span>
      <span className="tab-title">{status === "draft" ? "New chat" : title}</span>
    </div>
  );
});
