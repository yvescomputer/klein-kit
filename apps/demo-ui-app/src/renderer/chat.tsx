import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader2, RotateCcw, TriangleAlert } from "lucide-react";
import type { PermissionMode } from "@klein-kit/core";
import { Composer } from "./composer.js";
import { useComposerContext } from "./composer-context.js";
import { Message, Notice, Permission, Plan, Reasoning, Subagent, ToolCall } from "./items.js";
import { PROVIDER_LABELS, type Tab } from "./state.js";

export interface ChatViewProps {
  tab: Tab;
  active: boolean;
  onSend: (tabId: string, text: string) => void;
  onInterrupt: (tabId: string) => void;
  onModeChange: (tabId: string, mode: PermissionMode) => void;
  onModelChange: (tabId: string, model: string) => void;
  onRespondPermission: (tabId: string, requestId: string, allow: boolean) => void;
  onRestart: (tabId: string) => void;
}

/**
 * One tab's conversation. Every open tab stays mounted so switching keeps
 * scroll position, streaming text, and composer drafts intact; only the active
 * one is displayed.
 */
export const ChatView = memo(function ChatView({
  tab,
  active,
  onSend,
  onInterrupt,
  onModeChange,
  onModelChange,
  onRespondPermission,
  onRestart,
}: ChatViewProps) {
  const threadRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const scrollTop = useRef(0);
  const [composerHeight, setComposerHeight] = useState(90);
  const [focusRequest, setFocusRequest] = useState(0);
  const composerContext = useComposerContext();

  // Hidden panes have no layout, so scrollTop is captured on the way out and
  // reapplied (or re-pinned to the bottom) when the tab comes back.
  useLayoutEffect(() => {
    const thread = threadRef.current;
    if (!thread) return;
    if (active) {
      thread.scrollTop = pinnedToBottom.current ? thread.scrollHeight : scrollTop.current;
      return;
    }
    scrollTop.current = thread.scrollTop;
  }, [active]);

  useEffect(() => {
    const thread = threadRef.current;
    if (thread && active && pinnedToBottom.current) thread.scrollTop = thread.scrollHeight;
  }, [tab.items, active, composerHeight]);

  const send = useCallback(
    (text: string) => {
      pinnedToBottom.current = true;
      onSend(tab.id, text);
    },
    [onSend, tab.id],
  );

  const reference = useCallback(
    (text: string) => {
      composerContext.addItem({ kind: "message-reference", text });
      pinnedToBottom.current = true;
      setFocusRequest((current) => current + 1);
    },
    [composerContext.addItem],
  );

  const live = tab.status === "live" && !tab.ended;

  return (
    <div className="chat" data-active={active ? "true" : "false"}>
      <div
        className="thread"
        ref={threadRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          pinnedToBottom.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 120;
        }}
      >
        {tab.status === "starting" || tab.status === "cold" ? (
          <div className="pane-status">
            <Loader2 className="spin" size={15} />
            <span>
              {tab.status === "cold" ? "Waking this chat…" : "Starting"}{" "}
              {tab.provider ? PROVIDER_LABELS[tab.provider] : ""}
            </span>
          </div>
        ) : tab.status === "error" ? (
          <div className="pane-status">
            <TriangleAlert size={16} />
            <span className="pane-error">{tab.error ?? "Could not start this session."}</span>
            <button className="pane-retry" onClick={() => onRestart(tab.id)}>
              <RotateCcw size={13} /> Try again
            </button>
          </div>
        ) : tab.items.length === 0 ? (
          <div className="pane-status pane-empty">
            Ask {tab.provider ? PROVIDER_LABELS[tab.provider] : "your agent"} anything
          </div>
        ) : (
          <div className="thread-inner" style={{ paddingBottom: composerHeight + 60 }}>
            {tab.items.map((item) => {
              switch (item.kind) {
                case "user":
                  return (
                    <Message
                      key={item.id}
                      role="user"
                      text={item.text}
                      onReference={reference}
                    />
                  );
                case "assistant":
                  return (
                    <Message
                      key={item.id}
                      role="assistant"
                      streaming={item.streaming}
                      text={item.text}
                      onReference={reference}
                    />
                  );
                case "reasoning":
                  return <Reasoning item={item} key={item.id} />;
                case "tool":
                  return <ToolCall item={item} key={item.id} />;
                case "subagent":
                  return <Subagent item={item} key={item.id} />;
                case "plan":
                  return <Plan item={item} key={item.id} />;
                case "permission":
                  return (
                    <Permission
                      item={item}
                      key={item.id}
                      onRespond={(requestId, allow) =>
                        onRespondPermission(tab.id, requestId, allow)
                      }
                    />
                  );
                case "notice":
                  return <Notice item={item} key={item.id} />;
              }
            })}
          </div>
        )}
      </div>

      {tab.ended && tab.status !== "error" ? (
        <div className="ended-bar">
          <span>This session ended.</span>
          <button onClick={() => onRestart(tab.id)}>
            <RotateCcw size={12} /> Resume
          </button>
        </div>
      ) : (
        <Composer
          contextItems={composerContext.items}
          disabled={!live}
          focusRequest={focusRequest}
          focused={active && live}
          mode={tab.mode}
          model={tab.model}
          models={tab.models}
          modelDiscoveryError={tab.modelDiscoveryError}
          modelChangeSupported={tab.modelChangeSupported}
          provider={tab.provider ?? "claude"}
          running={tab.running}
          onClearContext={composerContext.clearItems}
          onHeightChange={setComposerHeight}
          onInterrupt={() => onInterrupt(tab.id)}
          onModeChange={(mode) => onModeChange(tab.id, mode)}
          onModelChange={(model) => onModelChange(tab.id, model)}
          onRemoveContext={composerContext.removeItem}
          onSend={send}
        />
      )}
    </div>
  );
});
