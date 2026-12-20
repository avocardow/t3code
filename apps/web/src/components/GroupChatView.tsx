import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  AuthOrchestrationOperateScope,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import { FolderIcon, GitBranchIcon, MessagesSquareIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTheme } from "~/hooks/useTheme";
import { isElectron } from "../env";
import {
  startAttachmentUpload,
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
} from "../lib/attachmentUploadQueue";
import { useRightPanelStore } from "../rightPanelStore";
import type { TimelineEntry } from "../session-logic";
import { useDictationShortcut } from "../speech/useDictationShortcut";
import { useEnvironmentSpeechInput } from "../speech/useEnvironmentSpeechInput";
import { TextFieldDictationCover, TextFieldSpeechControls } from "../speech/useTextFieldSpeech";
import { useProject, useQuietThreadShells } from "../state/entities";
import { primaryServerKeybindingsAtom } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";
import { openThreadGroupDialog } from "./ThreadGroupDialog";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { ChatCanvas, useThreadPanelLayout } from "./chat/ChatCanvas";
import { ChatHeader } from "./chat/ChatHeader";
import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerQueuedAttachmentRow,
} from "./chat/ComposerAttachmentStrip";
import { ComposerCommandMenu, composerSuggestionOptionId } from "./chat/ComposerCommandMenu";
import { ComposerCommandMenuLayer } from "./chat/ComposerCommandMenuLayer";
import { ComposerPrimaryActions } from "./chat/ComposerPrimaryActions";
import { ComposerSurface } from "./chat/ComposerSurface";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { ThreadPanelToggle } from "./chat/PanelLayoutControls";
import { ThreadMessageTimeline } from "./chat/ReadOnlyThreadTimeline";
import { ThreadDetailsCard } from "./chat/ThreadDetailsCard";
import { createChatCanvasStore } from "./chat/canvasStore";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "./composerContextPresentation";
import { mentionedMembers, type Chat, groupChatRoute, postMessage, useChats } from "./groupChat";
import {
  prepareGroupFile,
  metadata,
  storeGroupFiles,
  useGroupFileUrls,
  deleteGroupFiles,
  type GroupFile,
} from "./groupChatFiles";
import { PopoverCreateHandle } from "./ui/popover";
import { Select, SelectTrigger, SelectPopup, SelectItem } from "./ui/select";
import { SidebarInset } from "./ui/sidebar";
import { toastManager } from "./ui/toast";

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
  const canOperate = useEnvironmentScope(chat.environmentId, AuthOrchestrationOperateScope);
  const group = members.find((t) => t?.group?.id === chat.id)?.group;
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
          onEditGroup={
            canOperate && group && !chat.ended
              ? () =>
                  openThreadGroupDialog({
                    kind: "rename",
                    group,
                    threads: shells.filter((t) => t.group?.id === group.id),
                  })
              : undefined
          }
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
        <ExpandedImageDialogHost threadKey={chat.id} />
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
  const urls = useGroupFileUrls(
    chat.messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? []),
  );
  const entries = chat.messages.map(
    ({ author, text, model, attachments, createdAt = "" }, index): TimelineEntry => {
      const id = MessageId.make(chat.id + "-" + index);
      return {
        id,
        kind: "message",
        createdAt,
        message: {
          id,
          ...(attachments && {
            attachments: attachments.map((a) => ({ ...a, previewUrl: urls.get(a.id) })),
          }),
          role: author ? "assistant" : "user",
          ...(author && { authorName: model ? author + " · " + model : author }),
          text,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
          // Each participant reply is a complete turn, even in final-answer-only mode.
          runId: author ? RunId.make(id) : null,
        },
      };
    },
  );
  return (
    <ThreadMessageTimeline
      threadKey={chat.id}
      entries={entries}
      onImageExpand={(preview) => openExpandedImagePreview(chat.id, preview, true)}
      onFileOpen={(file) => {
        const url = urls.get(file.id);
        if (!url) return;
        const a = document.createElement("a");
        a.download = file.name;
        a.href = url;
        a.click();
      }}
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
  const [busy, setBusy] = useState(false);
  const ownerKey = "group-chat:" + chat.id;
  const voice = useEnvironmentSpeechInput({
    environmentId: chat.environmentId,
    ownerKey,
    label: chat.name,
    readsActivity: false,
    readDraft: () => ({
      text,
      selection: input.current?.readSelectionRange() ?? { start: caret, end: caret },
    }),
    commitDraft: (value, selection) => {
      setText(value);
      setCaret(selection.end);
      input.current?.requestSelectionRange(value, selection);
    },
  });
  const shortcutLabel = useDictationShortcut({
    keybindings: useAtomValue(primaryServerKeybindingsAtom),
    speech: voice,
    disabled: busy,
    terminalOpen: false,
    modelPickerOpen: false,
    targetRef: form,
  });
  const speech = { ...voice, ownerKey, shortcutLabel };
  const picker = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<GroupFile[]>([]);
  const previews = useRef(new Map<string, string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Revoke draft URLs on removal and unmount.
  useEffect(() => {
    const urls = previews.current;
    for (const [id, url] of urls)
      if (!files.some((f) => f.id === id)) {
        URL.revokeObjectURL(url);
        urls.delete(id);
      }
  }, [files]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release remaining previews when leaving this chat.
  useEffect(() => {
    const urls = previews.current;
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
    };
  }, []);
  async function pick(selectedFiles: File[]) {
    if (busy) return;
    if (files.length + selectedFiles.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      toastManager.add({
        type: "error",
        title: gt`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
      });
      return;
    }
    setBusy(true);
    try {
      const added = await Promise.all(selectedFiles.map(prepareGroupFile));
      if (!form.current) return;
      for (const item of added)
        if (item.type === "image") {
          item.previewUrl = URL.createObjectURL(item.file);
          previews.current.set(item.id, item.previewUrl);
        }
      setFiles((current) => [...current, ...added]);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Group chat request failed`,
        description: String(error),
      });
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }
  function send() {
    if (!busy) speech.submitAfterDictation((value) => void submit(value));
  }
  async function submit(value: string) {
    if (!value.trim() && !files.length) return;
    const ids = files.map((f) => f.id);
    const upload = files.length > 0 && mentionedMembers(chat.members, value).length > 0;
    setBusy(true);
    try {
      if (upload) {
        for (const image of files)
          startAttachmentUpload({ environmentId: chat.environmentId, image });
        await awaitAttachmentUploads(ids);
      }
      const uploads = upload
        ? getUploadedAttachments({ environmentId: chat.environmentId, images: files })
        : [];
      if (!uploads) {
        toastManager.add({
          type: "error",
          title: gt`Retry or remove failed uploads before sending.`,
        });
        return;
      }
      if (files.length) await storeGroupFiles(files);
      const sent = postMessage(chat.id, value.trim(), {
        attachments: files.map(metadata),
        uploads,
      });
      if (!sent) {
        deleteGroupFiles(ids);
        return;
      }
      setText("");
      setCaret(0);
      setFiles([]);
      scrollToEnd();
      await sent;
    } catch {
      toastManager.add({ type: "error", title: gt`Group chat request failed` });
    } finally {
      if (upload) for (const id of ids) releaseAttachmentUpload(id);
      setBusy(false);
      input.current?.focus();
    }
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
            <ComposerAttachInput
              ref={picker}
              onPickFiles={(selectedFiles) => void pick(selectedFiles)}
            />
            {files.length > 0 && (
              <div inert={busy}>
                <ComposerQueuedAttachmentRow
                  environmentId={chat.environmentId}
                  attachments={files.map((file) => ({
                    attachment: metadata(file),
                    url: file.type === "image" ? file.previewUrl : null,
                  }))}
                  onRemove={(id) => setFiles(files.filter((f) => f.id !== id))}
                  onOpen={() => {}}
                />
              </div>
            )}
            <TextFieldDictationCover speech={speech} inset="flush">
              <ComposerPromptEditorTiptap
                editorRef={input}
                draftKey={chat.id}
                value={text}
                cursor={caret}
                contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
                skills={[]}
                disabled={busy || speech.freezesEditor}
                literalText
                suggestionListId={listId}
                activeSuggestionId={
                  selected ? composerSuggestionOptionId(listId, selected.id) : undefined
                }
                ariaLabel={gt`Message ${{ title: chat.name }}`}
                placeholder={gt`Message the group or @mention a thread`}
                onPaste={(event) => {
                  if (event.clipboardData.files.length) {
                    event.preventDefault();
                    void pick(Array.from(event.clipboardData.files));
                  }
                }}
                onChange={(value, cursor) => {
                  setText(value);
                  setCaret(cursor);
                  setDismissed(false);
                  setIndex(0);
                }}
                onCommandKeyDown={(key, event) => {
                  if (event.isComposing || event.shiftKey) return false;
                  if (
                    selected &&
                    ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(key)
                  ) {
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
            </TextFieldDictationCover>
            <div className="mt-2 flex items-center justify-end gap-2">
              <div className="mr-auto" inert={busy || voice.freezesEditor}>
                <ComposerAttachButton onOpenPicker={() => picker.current?.click()} />
              </div>
              <TextFieldSpeechControls size="default" speech={speech} disabled={busy} />
              <ComposerPrimaryActions
                compact={false}
                canOperateThread
                pendingAction={null}
                isRunning={false}
                canInterrupt={false}
                isSendBusy={busy}
                sendDisabledReason={null}
                isEnvironmentUnavailable={false}
                isPreparingWorktree={false}
                voiceInputActive={voice.blocksSubmission}
                hasSendableContent={!!text.trim() || files.length > 0 || voice.blocksSubmission}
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
