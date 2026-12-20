import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { FolderIcon, GitBranchIcon, MessagesSquareIcon } from "lucide-react";
import { useProject, useQuietThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { useRightPanelStore } from "../rightPanelStore";
import { ChatCanvas, useThreadPanelLayout } from "./chat/ChatCanvas";
import { createChatCanvasStore } from "./chat/canvasStore";
import { ChatHeader } from "./chat/ChatHeader";
import { ThreadPanelToggle } from "./chat/PanelLayoutControls";
import { ThreadDetailsCard } from "./chat/ThreadDetailsCard";
import { PopoverCreateHandle } from "./ui/popover";
import { AuthOrchestrationOperateScope, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";

import { useId, useRef, useState } from "react";

import { useEnvironmentScope } from "../state/session";
import { Link, useNavigate } from "@tanstack/react-router";
import { isElectron } from "../env";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { SidebarInset } from "./ui/sidebar";
import { type Chat, groupChatRoute, postMessage, useChats } from "./groupChat";

import { Select, SelectTrigger, SelectPopup, SelectItem } from "./ui/select";
import { useTheme } from "~/hooks/useTheme";
import { ComposerCommandMenu, composerSuggestionOptionId } from "./chat/ComposerCommandMenu";
import { ComposerCommandMenuLayer } from "./chat/ComposerCommandMenuLayer";
import { ComposerSurface } from "./chat/ComposerSurface";
import { ComposerPrimaryActions } from "./chat/ComposerPrimaryActions";
import { ThreadMessageTimeline } from "./chat/ReadOnlyThreadTimeline";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "./composerContextPresentation";
import type { TimelineEntry } from "../session-logic";

export function GroupChatView({ chat }: { chat: Chat }) {
  const [store] = useState(createChatCanvasStore);
  const [handle] = useState(PopoverCreateHandle);
  const anchor = useRef<HTMLDivElement>(null);
  const ref = scopeThreadRef(chat.environmentId, ThreadId.make(chat.id));
  const { threadPanelPresentation, threadPanelOpen } = useThreadPanelLayout(
    store,
    ref,
    ref,
    false,
    null,
  );
  const shells = useQuietThreadShells();
  const members = chat.members.map((member) =>
    shells.find((t) => t.environmentId === chat.environmentId && t.id === member.id),
  );
  const first = members[0];
  const sharedProject = first && members.every((t) => t?.projectId === first.projectId);
  const project = useProject(
    sharedProject ? { environmentId: chat.environmentId, projectId: first.projectId } : null,
  );
  const checkout =
    sharedProject &&
    members.every((t) => t?.worktreePath === first.worktreePath && t?.branch === first.branch)
      ? first
      : null;
  const navigate = useNavigate();
  return (
    <SidebarInset role="main" className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      <WorkspacePageHeader electron={isElectron}>
        <ChatHeader
          activeThreadEnvironmentId={chat.environmentId}
          activeThreadId={ref.threadId}
          activeThreadTitle={chat.name}
          isServerThread={false}
          activeProject={project}
          parentThreadLink={null}
          rightPanelOpen={false}
          onOpenThread={(threadId) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams({ ...ref, threadId }),
            })
          }
        />
        <div ref={anchor} className="[-webkit-app-region:no-drag]">
          <ThreadPanelToggle
            threadPanelOpen={threadPanelOpen}
            threadPanelPresentation={threadPanelPresentation}
            threadPanelPopoverHandle={handle}
            threadPanelShortcutLabel={null}
            onToggleThreadPanel={() =>
              useRightPanelStore
                .getState()
                .setThreadPanelOpen(ref, threadPanelPresentation, !threadPanelOpen)
            }
          />
        </div>
      </WorkspacePageHeader>
      <ChatCanvas
        store={store}
        threadRef={ref}
        rightPanelOpen={false}
        preview={null}
        composerOverlayElement={null}
      >
        <Conversation key={chat.id} chat={chat} checkout={checkout} />
        <ThreadDetailsCard threadRef={ref} anchor={anchor} handle={handle} contentKey={chat.id}>
          {() => (
            <div className="p-2">
              <ChatSwitcher chat={chat} />
              {chat.members.map((m, i) => (
                <Link
                  key={m.id}
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams({ ...ref, threadId: m.id })}
                  className="flex min-w-0 items-center gap-2 rounded-lg p-2 text-sm hover:bg-accent"
                >
                  <MessagesSquareIcon className="size-4 shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate">{m.handle}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {members[i]?.modelSelection.model}
                    </span>
                  </span>
                </Link>
              ))}
            </div>
          )}
        </ThreadDetailsCard>
      </ChatCanvas>
    </SidebarInset>
  );
}
function ChatSwitcher({ chat }: { chat: Chat }) {
  const chats = useChats();
  const navigate = useNavigate();
  const gt = useGT();
  return (
    <>
      <h1 className="sr-only">
        <T>Group chat</T>
      </h1>
      <div className="[-webkit-app-region:no-drag] min-w-0 p-1">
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
    </>
  );
}

type Checkout = { branch: string | null; worktreePath: string | null } | null;
function Conversation({ chat, checkout }: { chat: Chat; checkout: Checkout }) {
  const canOperate = useEnvironmentScope(chat.environmentId, AuthOrchestrationOperateScope);
  const entries = chat.messages.map(({ author, text, createdAt = "" }, index): TimelineEntry => {
    const id = MessageId.make(chat.id + "-" + index);
    return {
      id,
      kind: "message",
      createdAt,
      message: {
        id,
        role: author ? "assistant" : "user",
        ...(author && { authorName: author }),
        text,
        createdAt,
        updatedAt: createdAt,
        streaming: false,
        // Each participant reply is a complete turn, even in final-answer-only mode.
        runId: author ? RunId.make(id) : null,
      },
    };
  });
  return (
    <ThreadMessageTimeline
      threadKey={chat.id}
      entries={entries}
      footer={
        chat.pending.length ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Waiting for <Var>{chat.pending.map((p) => p.name).join(", ")}</Var>…
            </T>
          </p>
        ) : null
      }
    >
      {({ scrollToEnd }) =>
        chat.ended ? (
          <p className="p-4 text-center text-sm text-muted-foreground">
            <T>This group chat has ended.</T>
          </p>
        ) : (
          canOperate && <Composer chat={chat} checkout={checkout} scrollToEnd={scrollToEnd} />
        )
      }
    </ThreadMessageTimeline>
  );
}

function Composer({
  chat,
  checkout,
  scrollToEnd,
}: {
  chat: Chat;
  checkout: Checkout;
  scrollToEnd: () => void;
}) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const form = useRef<HTMLFormElement>(null);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const listId = useId();
  const [dismissed, setDismissed] = useState(false);
  const [text, setText] = useState("");
  const input = useRef<ComposerPromptEditorHandle>(null);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const query = text.slice(0, caret).match(/(?:^|\s)@([^@\n]*)$/)?.[1];
  const matches =
    dismissed || query === undefined
      ? []
      : chat.members.filter((m) => m.handle.toLowerCase().includes(query.toLowerCase()));
  const selected = matches[index] ?? matches[0];

  function insert(handle: string) {
    if (query === undefined) return;
    const next = text.slice(0, caret - query.length) + handle + " ";
    setText(next + text.slice(caret));
    setCaret(next.length);
    input.current?.focus();
  }
  function send() {
    if (!text.trim()) return;
    postMessage(chat.id, text.trim());
    setText("");
    setCaret(0);
    input.current?.focus();
    scrollToEnd();
  }
  return (
    <div className="chat-composer-lane pb-5 pt-2">
      <ComposerSurface.Shell contextRow={!!checkout}>
        <ComposerSurface.Host>
          <form
            ref={form}
            data-chat-composer-form="true"
            className="relative px-3.5 pt-3 pb-2"
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
          >
            <div ref={setAnchor} />
            {selected && (
              <ComposerCommandMenuLayer anchor={anchor}>
                <ComposerCommandMenu
                  listId={listId}
                  composerFormRef={form}
                  items={matches.map((member) => ({
                    type: "thread",
                    id: member.id,
                    thread: { environmentId: chat.environmentId, threadId: member.id },
                    label: member.handle,
                    description: "",
                  }))}
                  resolvedTheme={resolvedTheme}
                  isLoading={false}
                  triggerKind={null}
                  activeItemId={selected.id}
                  onHighlightedItemChange={(id) =>
                    setIndex(
                      Math.max(
                        0,
                        matches.findIndex((m) => m.id === id),
                      ),
                    )
                  }
                  onSelect={(item) => insert(item.label)}
                  onDismiss={() => setDismissed(true)}
                />
              </ComposerCommandMenuLayer>
            )}
            <ComposerPromptEditorTiptap
              editorRef={input}
              draftKey={chat.id}
              value={text}
              cursor={caret}
              contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
              skills={[]}
              disabled={false}
              literalText
              suggestionListId={listId}
              activeSuggestionId={
                selected ? composerSuggestionOptionId(listId, selected.id) : undefined
              }
              ariaLabel={gt`Message ${{ title: chat.name }}`}
              placeholder={gt`Message the group or @mention a thread`}
              onPaste={() => {}}
              onChange={(value, cursor) => {
                setText(value);
                setCaret(cursor);
                setDismissed(false);
                setIndex(0);
              }}
              onCommandKeyDown={(key, event) => {
                if (event.isComposing || event.shiftKey) return false;
                if (selected && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(key)) {
                  if (key === "Escape") setDismissed(true);
                  else if (key === "Enter" || key === "Tab") insert(selected.handle);
                  else
                    setIndex(
                      (index + (key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length,
                    );
                  return true;
                }
                if (key !== "Enter") return false;
                send();
                return true;
              }}
            />
            <div className="mt-2 flex items-center justify-end">
              <ComposerPrimaryActions
                compact={false}
                canOperateThread
                pendingAction={null}
                isRunning={false}
                canInterrupt={false}
                isSendBusy={false}
                sendDisabledReason={null}
                isEnvironmentUnavailable={false}
                isPreparingWorktree={false}
                hasSendableContent={!!text.trim()}
                onPreviousPendingQuestion={() => {}}
                onInterrupt={() => {}}
              />
            </div>
          </form>
        </ComposerSurface.Host>
        {checkout && (
          <ComposerSurface.ContextStrip className="text-xs">
            <FolderIcon className="size-3.5 shrink-0" />
            <span className="truncate">{checkout.worktreePath ?? gt`Local checkout`}</span>
            {checkout.branch && (
              <>
                <GitBranchIcon className="ms-auto size-3.5 shrink-0" />
                <span className="truncate">{checkout.branch}</span>
              </>
            )}
          </ComposerSurface.ContextStrip>
        )}
      </ComposerSurface.Shell>
    </div>
  );
}
