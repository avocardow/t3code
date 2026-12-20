import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { ArrowUpIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useEnvironmentScope } from "../state/session";
import { useNavigate } from "@tanstack/react-router";
import { isElectron } from "../env";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { SidebarInset } from "./ui/sidebar";
import { type Chat, groupChatRoute, postMessage, useChats } from "./groupChat";
import { Button } from "./ui/button";

import { Select, SelectTrigger, SelectPopup, SelectItem } from "./ui/select";
import { Textarea } from "./ui/textarea";

export function GroupChatView({ chat }: { chat: Chat }) {
  return (
    <SidebarInset role="main" className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron}>
        <ChatSwitcher chat={chat} />
      </WorkspacePageHeader>
      <Conversation key={chat.id} chat={chat} />
    </SidebarInset>
  );
}

function ChatSwitcher({ chat }: { chat: Chat }) {
  const chats = useChats();
  const navigate = useNavigate();
  const gt = useGT();
  return (
    <>
      <h1 className="shrink-0 text-sm font-medium max-sm:sr-only">
        <T>Group chat</T>
      </h1>
      <div className="[-webkit-app-region:no-drag] min-w-0 max-w-[50%]">
        <Select
          value={chat.id}
          onValueChange={(id) => {
            if (id) void navigate(groupChatRoute(id));
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Switch group chat`}>
            <span className="truncate">{chat.name}</span>
          </SelectTrigger>
          <SelectPopup>
            {chats.map((room) => (
              <SelectItem key={room.id} value={room.id}>
                <span className="truncate">{room.name}</span>
                {room.ended && (
                  <span className="text-muted-foreground">
                    <T>Ended</T>
                  </span>
                )}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <p className="truncate text-xs text-muted-foreground">
        {chat.members.map((m) => m.handle).join(", ")}
      </p>
    </>
  );
}

function Conversation({ chat }: { chat: Chat }) {
  const canOperate = useEnvironmentScope(chat.environmentId, AuthOrchestrationOperateScope);
  const log = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep new messages and pending replies in view
  useLayoutEffect(() => {
    if (!chat.messages.length && !chat.pending.length) return;
    const node = log.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [chat.messages.length, chat.pending.length]);
  return (
    <>
      <div
        ref={log}
        role="log"
        className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 py-6 text-sm leading-relaxed wrap-anywhere"
      >
        <div className="mx-auto w-full max-w-(--chat-content-max-width) space-y-6">
          {chat.messages.map(({ author, text }, index) => (
            <div
              // oxlint-disable-next-line react/no-array-index-key -- messages are append-only and can be identical
              key={index}
              className={
                author
                  ? undefined
                  : "ms-auto w-fit max-w-[80%] rounded-2xl bg-message px-4 py-2 text-message-foreground"
              }
            >
              <div
                className={author ? "mb-1 text-xs font-medium text-muted-foreground" : "sr-only"}
                dir="auto"
              >
                {author || <T>You</T>}
              </div>
              <p className="whitespace-pre-wrap" dir="auto">
                {text}
              </p>
            </div>
          ))}
          {chat.pending.length > 0 && (
            <p className="text-xs text-muted-foreground">
              <T>
                Waiting for <Var>{chat.pending.map((p) => p.name).join(", ")}</Var>…
              </T>
            </p>
          )}
        </div>
      </div>
      {chat.ended ? (
        <p className="p-4 text-center text-sm text-muted-foreground">
          <T>This group chat has ended.</T>
        </p>
      ) : (
        canOperate && <Composer chat={chat} />
      )}
    </>
  );
}

function Composer({ chat }: { chat: Chat }) {
  const gt = useGT();
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const query = text.slice(0, caret).match(/(?:^|\s)@([^@\n]*)$/)?.[1];
  const matches =
    query === undefined
      ? []
      : chat.members.filter((m) => m.handle.toLowerCase().includes(query.toLowerCase()));
  const selected = matches[index] ?? matches[0];

  function suggest(field: HTMLTextAreaElement) {
    setCaret(field.selectionStart === field.selectionEnd ? field.selectionStart : 0);
    setIndex(0);
  }

  function insert(handle: string) {
    const field = input.current;
    if (!field || query === undefined) return;
    field.setRangeText(handle + " ", caret - query.length, caret, "end");
    setText(field.value);
    setCaret(0);
    field.focus();
  }

  function send() {
    if (!text.trim()) return;
    postMessage(chat.id, text.trim());
    input.current?.focus();
    setText("");
    setCaret(0);
  }
  return (
    <div className="mx-auto flex w-full max-w-(--chat-content-max-width) items-end gap-2 px-4 pb-6 pt-3">
      <div className="relative min-w-0 flex-1">
        {selected && (
          <div className="absolute inset-x-0 bottom-full z-10 mb-2 max-h-40 overflow-y-auto rounded-lg border bg-popover p-1 shadow-md">
            {matches.map((member) => (
              <button
                type="button"
                key={member.id}
                tabIndex={-1}
                ref={
                  member === selected
                    ? (node) => {
                        node?.scrollIntoView({ block: "nearest" });
                      }
                    : undefined
                }
                className="block w-full truncate rounded-md px-2 py-1.5 text-start text-sm hover:bg-accent aria-pressed:bg-accent"
                aria-pressed={member === selected}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insert(member.handle)}
              >
                @{member.handle}
              </button>
            ))}
          </div>
        )}
        <Textarea
          ref={input}
          rows={2}
          value={text}
          aria-label={gt`Message`}
          placeholder={gt`Message the group or @mention a thread`}
          onChange={(e) => {
            setText(e.currentTarget.value);
            suggest(e.currentTarget);
          }}
          onClick={(e) => suggest(e.currentTarget)}
          onKeyUp={(e) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key))
              suggest(e.currentTarget);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.shiftKey) return;
            if (selected && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
              e.preventDefault();
              e.stopPropagation();
              if (e.key === "Escape") setCaret(0);
              else if (e.key === "Enter" || e.key === "Tab") insert(selected.handle);
              else
                setIndex(
                  (index + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length,
                );
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              send();
            }
          }}
        />
      </div>
      <Button size="icon" aria-label={gt`Send`} disabled={!text.trim()} onClick={send}>
        <ArrowUpIcon />
      </Button>
    </div>
  );
}
