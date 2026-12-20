import { renderAssistantCitationsAsText } from "@t3tools/shared/assistantCitations";
import { Button } from "./ui/button";
import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../lib/utils";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";

import { useEffect, useRef, useState } from "react";
import { useTheme } from "~/hooks/useTheme";
import { isElectron } from "../env";
import {
  startAttachmentUpload,
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseAttachmentUpload,
  releaseDraftAttachments,
} from "../lib/attachmentUploadQueue";
import { useRightPanelStore } from "../rightPanelStore";
import type { TimelineEntry } from "../session-logic";
import { useEnvironmentIdentities } from "../state/environments";
import { useProject, useQuietThreadShell, useQuietThreadShells } from "../state/entities";
import { primaryServerKeybindingsAtom, providersIgnoringCheckedAtAtom } from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
import { buildThreadRouteParams } from "../threadRoutes";
import { openThreadGroupDialog } from "./ThreadGroupDialog";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { ChatCanvas, useThreadPanelLayout } from "./chat/ChatCanvas";
import { ChatHeader } from "./chat/ChatHeader";
import { ComposerSurface } from "./chat/ComposerSurface";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { ThreadPanelToggle } from "./chat/PanelLayoutControls";
import { ThreadMessageTimeline } from "./chat/ReadOnlyThreadTimeline";
import { ThreadDetailsCard } from "./chat/ThreadDetailsCard";
import { createChatCanvasStore } from "./chat/canvasStore";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import { buildComposerPromptHistoryEntries } from "./chat/composerPromptHistory";
import { useComposerDraftStore, useComposerThreadDraft } from "../composerDraftStore";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { MarkdownMentions } from "./ChatMarkdown";
import { groupMentionMarkdown } from "./groupMentions";
import {
  retryDelivery,
  expandEveryone,
  updateChat,
  mentionedMembers,
  type Chat,
  postMessage,
  stopChat,
} from "./groupChat";
import {
  useGroupDraftFiles,
  metadata,
  storeGroupFiles,
  useGroupFileUrls,
  deleteGroupFiles,
} from "./groupChatFiles";
import { PopoverCreateHandle } from "./ui/popover";
import { GroupChatDetails, memberAccent, RecipientChip } from "./GroupChatDetails";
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
    sharedProject ? { environmentId: first.environmentId, projectId: first.projectId } : null,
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
  const composer = useRef<ChatComposerHandle>(null);
  const authors = [...chat.members, ...(chat.former ?? [])];
  const renderMentions = groupMentionMarkdown(authors);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mark delivered replies seen only while the window has focus.
  useEffect(() => {
    function mark() {
      if (document.hasFocus() && (chat.read ?? 0) < chat.messages.length)
        void updateChat(chat.id, (current) =>
          (current.read ?? 0) < chat.messages.length
            ? { ...current, read: chat.messages.length }
            : undefined,
        );
    }
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [chat.id, chat.messages.length, chat.read]);
  const urls = useGroupFileUrls(
    chat.messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? []),
  );
  const [entryCache] = useState(() => new Map<string, TimelineEntry>());
  const messages = [
    ...chat.messages.map((message, index) => ({
      ...message,
      position: message.position ?? index,
      live: false,
    })),
    ...chat.pending.map((turn, index) => ({
      id: turn.messageId,
      author: turn.name,
      text: "",
      model: undefined,
      attachments: undefined,
      createdAt: turn.createdAt,
      position: turn.position ?? chat.messages.length + index,
      live: true,
    })),
  ].sort((a, b) => a.position - b.position);
  const entries = messages.map(
    ({
      id: savedId,
      author,
      text,
      model,
      attachments,
      createdAt = "",
      live,
      position,
    }): TimelineEntry => {
      const indexOfMember = author ? authors.findIndex((m) => m.handle === author) : -1;
      const member = authors[indexOfMember];
      const id = savedId ?? MessageId.make(chat.id + "-" + position);
      const cacheKey = JSON.stringify([
        id,
        live,
        chat.ended,
        indexOfMember,
        !!member && chat.members.includes(member),
      ]);
      const cached = entryCache.get(cacheKey);
      if (cached && !attachments) return cached;
      const entry: TimelineEntry = {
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
              ...(live && { chatId: chat.id }),
              ...(!chat.ended &&
                member &&
                chat.members.includes(member) && { replyChatId: chat.id }),
              model,
              accent: memberAccent(member?.accent ?? indexOfMember),
              threadRef: member ? scopeThreadRef(member.environmentId, member.id) : null,
            },
          }),
          text,
          createdAt,
          updatedAt: createdAt,
          streaming: live,
          // Each participant reply is a complete turn, even in final-answer-only mode.
          runId: author ? RunId.make(id) : null,
        },
      };
      if (!attachments && !live) entryCache.set(cacheKey, entry);
      return entry;
    },
  );
  return (
    <MarkdownMentions value={renderMentions}>
      <div role="status" className="sr-only">
        {chat.pending.length > 0 && (
          <T>
            Waiting for <Var>{chat.pending.map((p) => p.name).join(", ")}</Var>…
          </T>
        )}
      </div>
      <ThreadMessageTimeline
        threadKey={chat.id}
        {...(!chat.ended &&
          allowed.size && {
            citationScope: scopeThreadRef(chat.environmentId, ThreadId.make(chat.id)),
            onCiteAssistantText: (citation, anchor) =>
              composer.current?.citeAssistantText(citation, anchor) ?? false,
          })}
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
      >
        {({ scrollToEnd }) =>
          chat.ended ? (
            <p className="p-4 text-center text-sm text-muted-foreground">
              <T>This group chat has ended.</T>
            </p>
          ) : (
            allowed.size > 0 && (
              <Composer
                composer={composer}
                entries={entries}
                chat={chat}
                scrollToEnd={scrollToEnd}
              />
            )
          )
        }
      </ThreadMessageTimeline>
    </MarkdownMentions>
  );
}

const noop = () => {};

function Composer({
  composer,
  chat,
  scrollToEnd,
  entries,
}: {
  chat: Chat;
  scrollToEnd: () => void;
  entries: TimelineEntry[];
  composer: React.RefObject<ChatComposerHandle | null>;
}) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();

  const prompt = useRef("");
  const [busy, setBusy] = useState(false);
  const identities = useEnvironmentIdentities();
  const [target] = useState(() => scopeThreadRef(chat.environmentId, ThreadId.make(chat.id)));
  const draft = useComposerThreadDraft(target);
  const allowed = useEnvironmentsWithScope(chat.members, AuthOrchestrationOperateScope);
  useGroupDraftFiles(target, draft.files);
  function groupText({
    prompt,
    threadContexts,
  }: Pick<ReturnType<ChatComposerHandle["getSendContext"]>, "prompt" | "threadContexts">) {
    return replaceComposerContextReferences(renderAssistantCitationsAsText(prompt), (ref) => {
      if (ref.kind === "file" || ref.kind === "image") return "";
      const record = threadContexts.find((r) => r.contextId === ref.contextId);
      if (!record) return ref.label;
      const member = chat.members.find(
        (m) => m.id === record.threadId && m.environmentId === record.environmentId,
      );
      return member ? "@" + member.handle : formatThreadLink(record, record.title);
    });
  }
  // Scope workspace suggestions to the first recipient without moving the group draft.
  const preview = expandEveryone(chat.members, groupText(draft));
  const recipients = mentionedMembers(chat.members, preview);
  const member = recipients[0] ?? chat.members[0]!;
  const { environmentId } = member;
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, member.id));
  const project = useProject(thread ? { environmentId, projectId: thread.projectId } : null);
  const cwd = thread?.worktreePath ?? project?.workspaceRoot ?? null;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const focus = () => composer.current?.focusAtEnd();
  async function submit() {
    const context = composer.current?.getSendContext();
    if (!context || busy) return;
    const value = expandEveryone(chat.members, groupText(context));
    const files = [...context.images, ...context.files];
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
    let stored = false;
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
      if (files.length) {
        await storeGroupFiles(files);
        stored = true;
      }
      const sent = await postMessage(chat.id, value.trim(), {
        attachments: files.map(metadata),
        uploads,
      });
      if (!sent) {
        deleteGroupFiles(ids);
        return;
      }
      stored = false;
      const store = useComposerDraftStore.getState();
      const current = store.getComposerDraft(target);
      if (
        current?.prompt === context.prompt &&
        current.images === context.images &&
        current.files === context.files
      ) {
        store.clearComposerContent(target);
        releaseDraftAttachments(files);
        prompt.current = "";
        composer.current?.resetCursorState({ prompt: "", cursor: 0 });
        for (const image of context.images) URL.revokeObjectURL(image.previewUrl);
      }
      scrollToEnd();
    } catch {
      if (stored) deleteGroupFiles(ids);
      toastManager.add({ type: "error", title: gt`Group chat request failed` });
    } finally {
      for (const id of uploadIds) releaseAttachmentUpload(id);
      setBusy(false);
      focus();
    }
  }
  return (
    <div className="chat-composer-lane pt-1.5 pb-4 sm:pt-2 sm:pb-5">
      {chat.failed?.map((turn) => (
        <div
          key={turn.messageId}
          className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground"
        >
          <span className="truncate">
            {turn.name} · <T>Group chat request failed</T>
          </span>
          <Button
            disabled={!allowed.has(turn.environmentId)}
            size="xs"
            variant="ghost"
            onClick={() => retryDelivery(chat.id, turn.messageId)}
          >
            <T>Retry</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => retryDelivery(chat.id, turn.messageId, true)}
          >
            <T>Dismiss</T>
          </Button>
        </div>
      ))}
      {draft.prompt.trim() && (
        <div className="truncate px-3 pb-1.5 text-xs text-muted-foreground" role="status">
          {recipients.length ? (
            <div className="flex flex-wrap items-center gap-1">
              <span className="sr-only">
                <T>
                  To <Var>{recipients.map((m) => m.handle).join(", ")}</Var>
                </T>
              </span>
              {recipients.map((m) => (
                <RecipientChip key={m.handle} member={m} chat={chat} length={preview.length} />
              ))}
            </div>
          ) : (
            <T>No agents will reply</T>
          )}
        </div>
      )}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <ChatComposer
            groupChat={{
              name: chat.name,
              participants: chat.members.map((m) => ({
                type: "thread",
                id: "group:" + m.handle,
                thread: scopeThreadRef(m.environmentId, m.id),
                label: m.handle,
                description:
                  identities.find((e) => e.environmentId === m.environmentId)?.label ?? "",
              })),
            }}
            composerDraftTarget={target}
            routeThreadRef={target}
            routeKind="server"
            draftId={null}
            environmentId={environmentId}
            canOperateThread
            attachmentUploadsCapabilityKnown
            supportsAttachmentUploads
            supportsQuestionAttachments={false}
            maxFileAttachmentBytes={PROVIDER_SEND_TURN_MAX_FILE_BYTES}
            multipleModelSelections={null}
            supportsMultipleModels={false}
            onMultipleModelSelectionsChange={noop}
            activeThreadId={target.threadId}
            activeThread={undefined}
            activeThreadRuns={[]}
            readPromptHistory={() => ({
              entries: buildComposerPromptHistoryEntries(
                entries.flatMap((e) => (e.kind === "message" ? [e.message] : [])),
              ),
              earlier: null,
            })}
            forceExpandedOnMobile={false}
            projectSelectionRequired={false}
            phase={chat.pending.length ? "running" : "ready"}
            canInterrupt={!!chat.pending.length}
            isSendBusy={busy}
            canResume={false}
            sendDisabledReason={null}
            isPreparingWorktree={false}
            canSteer={false}
            bannerItems={[]}
            resumeCompactionTokens={null}
            keepFullHistory={false}
            onToggleKeepFullHistory={noop}
            environmentUnavailable={null}
            activePendingApproval={null}
            pendingApprovals={[]}
            onHeldRequestIdsChange={noop}
            pendingUserInputs={[]}
            activePendingIsResponding={false}
            respondingRequestIds={[]}
            runtimeMode={thread?.runtimeMode ?? "full-access"}
            lockedProvider={null}
            providerStatuses={[...resolveProvidersForCwd(providers, cwd)]}
            providerCatalogKnown
            activeProjectDefaultModelSelection={project?.defaultModelSelection}
            activeThreadModelSelection={thread?.modelSelection}
            activeProjectId={thread?.projectId ?? null}
            compactThreadUnavailable
            compactDisabled
            resolvedTheme={resolvedTheme}
            settings={settings}
            keybindings={keybindings}
            getShortcutContext={() => ({
              terminalFocus: false,
              terminalOpen: false,
              previewFocus: false,
              previewOpen: false,
              composerFocus: true,
              editableFocus: true,
              turnRunning: chat.pending.length > 0,
              modelPickerOpen: false,
              isWeb: !isElectron,
              isDesktop: isElectron,
            })}
            terminalOpen={false}
            gitCwd={cwd}
            pullRequestProjectId={thread?.projectId ?? null}
            pullRequestRepository={sourceControlClients.repositorySelector(
              project?.repositoryIdentity,
            )}
            threadPullRequests={thread?.pullRequests}
            onComposerOverlayHeightChange={noop}
            permissionsShownInStrip
            promptRef={prompt}
            composerImagesRef={useRef([])}
            composerFilesRef={useRef([])}
            composerTerminalContextsRef={useRef([])}
            composerRef={composer}
            onPageScrollKeyDown={() => false}
            onPageScrollKeyUp={noop}
            onPageScrollRelease={noop}
            editingQueuedAttachments={null}
            onRemoveEditingQueuedAttachment={noop}
            onCompactContext={noop}
            onSend={(event) => {
              event?.preventDefault();
              void submit();
            }}
            onSteerNextQueuedMessage={() => false}
            onResume={noop}
            onInterrupt={() => stopChat(chat.id)}
            onSelectActivePendingUserInputOption={() => false}
            onAdvanceActivePendingUserInput={noop}
            onDismissActivePendingUserInput={noop}
            onPreviousActivePendingUserInputQuestion={noop}
            onChangeActivePendingUserInputCustomAnswer={noop}
            onProviderModelSelect={noop}
            onOpenProviderSetup={noop}
            getModelDisabledReason={() => null}
            handleRuntimeModeChange={noop}
            focusComposer={focus}
            scheduleComposerFocus={focus}
            setThreadError={(_, error) => {
              if (error) toastManager.add({ type: "error", title: error });
            }}
            onExpandImage={(preview) => openExpandedImagePreview(chat.id, preview, true)}
            onFileOpen={noop}
          />
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}
