import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../lib/utils";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";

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
import { useEnvironmentIdentities } from "../state/environments";
import { useProject, useQuietThreadShells } from "../state/entities";
import { primaryServerKeybindingsAtom } from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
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
import { composerMainSurfaceClassName, ComposerSurface } from "./chat/ComposerSurface";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { ThreadPanelToggle } from "./chat/PanelLayoutControls";
import { ThreadMessageTimeline } from "./chat/ReadOnlyThreadTimeline";
import { ThreadDetailsCard } from "./chat/ThreadDetailsCard";
import { createChatCanvasStore } from "./chat/canvasStore";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "./composerContextPresentation";
import { MarkdownMentions } from "./ChatMarkdown";
import { groupMentionExtension, groupMentionMarkdown } from "./groupMentions";
import { mentionedMembers, type Chat, postMessage } from "./groupChat";
import {
  prepareGroupFile,
  metadata,
  storeGroupFiles,
  useGroupFileUrls,
  deleteGroupFiles,
  type GroupFile,
} from "./groupChatFiles";
import { PopoverCreateHandle } from "./ui/popover";
import { GroupChatDetails, memberAccent } from "./GroupChatDetails";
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
    shells.find((t) => t.environmentId === member.environmentId && t.id === member.id),
  );
  const allowed = useEnvironmentsWithScope(chat.members, AuthOrchestrationOperateScope);
  const group = members.find((t) => t?.group?.id === chat.id)?.group;
  const first = members[0];
  const sharedProject =
    first &&
    members.every(
      (t) => t?.environmentId === first.environmentId && t.projectId === first.projectId,
    );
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
            chat.members.every((m) => allowed.has(m.environmentId)) && group && !chat.ended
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
        <Conversation key={chat.id} chat={chat} />
        <ThreadDetailsCard threadRef={ref} anchor={anchor} handle={handle} contentKey={chat.id}>
          {() => (
            <GroupChatDetails
              chat={chat}
              members={members}
              cwd={checkout?.worktreePath ?? project?.workspaceRoot ?? null}
            />
          )}
        </ThreadDetailsCard>
      </ChatCanvas>
    </SidebarInset>
  );
}
function Conversation({ chat }: { chat: Chat }) {
  const allowed = useEnvironmentsWithScope(chat.members, AuthOrchestrationOperateScope);
  const [renderMentions] = useState(() => groupMentionMarkdown(chat.members));
  const urls = useGroupFileUrls(
    chat.messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? []),
  );
  const entries = chat.messages.map(
    ({ author, text, model, attachments, createdAt = "" }, index): TimelineEntry => {
      const indexOfMember = author ? chat.members.findIndex((m) => m.handle === author) : -1;
      const member = chat.members[indexOfMember];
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
          ...(author && {
            groupAuthor: {
              name: author,
              model,
              accent: memberAccent(indexOfMember),
              threadRef: member ? scopeThreadRef(member.environmentId, member.id) : null,
            },
          }),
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
    <MarkdownMentions value={renderMentions}>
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
            allowed.size > 0 && <Composer chat={chat} scrollToEnd={scrollToEnd} />
          )
        }
      </ThreadMessageTimeline>
    </MarkdownMentions>
  );
}

function Composer({ chat, scrollToEnd }: { chat: Chat; scrollToEnd: () => void }) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const form = useRef<HTMLFormElement>(null);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const listId = useId();
  const environmentIdentities = useEnvironmentIdentities();
  const [mentionExtension] = useState(() => groupMentionExtension(chat.members));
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
    const environments = new Set(
      files.length ? mentionedMembers(chat.members, value).map((m) => m.environmentId) : [],
    );
    // Upload queue keys are client-wide, but each server issues its own attachment IDs.
    const batches = Array.from(environments, (environmentId) => ({
      environmentId,
      images: files.map((file) => ({ ...file, id: randomUUID() })),
    }));
    const uploadIds = batches.flatMap((batch) => batch.images.map((image) => image.id));
    setBusy(true);
    try {
      for (const { environmentId, images } of batches)
        for (const image of images) startAttachmentUpload({ environmentId, image });
      if (uploadIds.length) await awaitAttachmentUploads(uploadIds);
      const uploads = new Map<EnvironmentId, ChatAttachment[]>();
      for (const batch of batches) {
        const ready = getUploadedAttachments(batch);
        if (!ready) {
          toastManager.add({
            type: "error",
            title: gt`Retry or remove failed uploads before sending.`,
          });
          return;
        }
        uploads.set(batch.environmentId, ready);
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
      for (const id of uploadIds) releaseAttachmentUpload(id);
      setBusy(false);
      input.current?.focus();
    }
  }
  return (
    <div className="chat-composer-lane pt-1.5 pb-4 sm:pt-2 sm:pb-5">
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <form
            ref={form}
            data-chat-composer-form="true"
            className={composerMainSurfaceClassName()}
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
          >
            <div className="relative px-4 pt-3.5 pb-2 sm:pt-4">
              <div ref={setAnchor} />
              {selected && (
                <ComposerCommandMenuLayer anchor={anchor}>
                  <ComposerCommandMenu
                    listId={listId}
                    composerFormRef={form}
                    items={matches.map((member) => ({
                      type: "thread",
                      id: member.handle,
                      thread: { environmentId: member.environmentId, threadId: member.id },
                      label: member.handle,
                      description:
                        environmentIdentities.find(
                          (env) => env.environmentId === member.environmentId,
                        )?.label ?? "",
                    }))}
                    resolvedTheme={resolvedTheme}
                    isLoading={false}
                    triggerKind={null}
                    activeItemId={selected.handle}
                    onHighlightedItemChange={(id) =>
                      setIndex(
                        Math.max(
                          0,
                          matches.findIndex((m) => m.handle === id),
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
                  literalExtension={mentionExtension}
                  literalText
                  suggestionListId={listId}
                  activeSuggestionId={
                    selected ? composerSuggestionOptionId(listId, selected.handle) : undefined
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
                          (index + (key === "ArrowDown" ? 1 : -1) + matches.length) %
                            matches.length,
                        );
                      return true;
                    }
                    if (key !== "Enter") return false;
                    send();
                    return true;
                  }}
                />
              </TextFieldDictationCover>
            </div>
            <div
              data-chat-composer-footer="true"
              className="flex min-w-0 items-center justify-end gap-2 px-2 pb-2"
            >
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
      </ComposerSurface.Shell>
    </div>
  );
}
