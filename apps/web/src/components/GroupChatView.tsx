import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ScopedThreadRef,
  type ChatAttachment,
  type EnvironmentId,
  RunId,
  ThreadId,
  type ServerProvider,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { renderAssistantCitationsAsText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Model from "@t3tools/shared/model";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { Link, useNavigate } from "@tanstack/react-router";
import { Effect } from "effect";
import { groupBy } from "effect/Array";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, ChevronDownIcon, MessagesSquareIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useComposerHandleContext } from "../composerHandleContext";
import { useTheme } from "~/hooks/useTheme";
import {
  useComposerDraftStore,
  useComposerThreadDraft,
  composerTargetKey,
} from "../composerDraftStore";
import { isElectron } from "../env";
import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import { useEnvironmentSettings, useClientSettings } from "../hooks/useSettings";
import { useFormattingLocale } from "../i18n/I18nProvider";
import * as Queue from "../lib/attachmentUploadQueue";
import { getDocumentActivity, subscribeDocumentActivity } from "../lib/documentActivity";
import { randomUUID } from "../lib/utils";
import { getCustomModelOptionsByInstance } from "../modelSelection";
import { providerInstanceEntriesFor } from "../providerInstances";
import { selectThreadPanelOpen, useRightPanelStore } from "../rightPanelStore";
import type { TimelineEntry } from "../session-logic";
import { useProject } from "../state/entities";
import { useEnvironmentIdentities } from "../state/environments";
import { environmentQueryDataAtom } from "../state/query";
import {
  primaryServerKeybindingsAtom,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
import { environmentThreadShells, environmentThreadDetails as details } from "../state/threads";
import { MarkdownMentions } from "./ChatMarkdown";
import { GroupMemberIdentity, GroupMemberIcon } from "./GroupMemberIdentity";
import { GroupTurnActivity } from "./GroupTurnActivity";
import { openThreadGroupDialog } from "./ThreadGroupDialog";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { ChatCanvas } from "./chat/ChatCanvas";
import { useChatCanvas } from "./chat/ChatCanvasContext";
import { ChatComposer, type ChatComposerHandle, type ChatComposerProps } from "./chat/ChatComposer";
import { ChatHeader } from "./chat/ChatHeader";
import { ComposerSurface } from "./chat/ComposerSurface";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { PanelLayoutControls } from "./chat/PanelLayoutControls";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
import { ThreadMessageTimeline, type TimelineControls } from "./chat/ReadOnlyThreadTimeline";
import { ThreadDetailsCard } from "./chat/ThreadDetailsCard";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "./chat/ThreadDetailsSection";
import { ThreadDetailsContext, ThreadDetailsUsage } from "./chat/ThreadDetailsUsage";
import { createChatCanvasStore } from "./chat/canvasStore";
import { buildComposerPromptHistoryEntries } from "./chat/composerPromptHistory";
import { cancelHeldComposerSend } from "./chat/preparingComposerImages";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { resolveThreadDetailsVisibility } from "./chat/threadDetailsItems";
import { useApplyThreadModelPick } from "./chat/useApplyThreadModelPick";
import { useComposerFocus } from "./chat/useComposerFocus";
import * as Group from "./groupChat";
import * as Storage from "./groupChatStorage";
import { readGroupContext, groupContext } from "./groupChatTransport";
import { groupMentionMarkdown, mentionParticipant, type GroupChatMenu } from "./groupMentions";
import { Button } from "./ui/button";
import { PopoverCreateHandle } from "./ui/popover";
import { Select, SelectTrigger, SelectPopup, SelectItem } from "./ui/select";
import { SidebarInset } from "./ui/sidebar";
import { toastManager } from "./ui/toast";

const participantShells = Atom.family((refs: ScopedThreadRef[]) =>
  Atom.make((get) => refs.map((ref) => get(environmentThreadShells.quietThreadShellAtom(ref)))),
);

function useGroupConversation(saved: Group.Chat) {
  const active = Group.activeMembers(saved);
  const refs = active.map(Group.memberRef);
  const members = useAtomValue(participantShells(refs));
  const labels = new Map(useEnvironmentIdentities().map((e) => [e.environmentId, e.label]));
  const participants = active.map((m, i) => ({
    ...m,
    ref: refs[i]!,
    thread: members[i] ?? null,
    label: labels.get(m.environmentId),
  }));
  const { id, environmentId } = saved;
  const target = useActiveThreadRef({ environmentId, id: ThreadId.make(id) })!;
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const allowed = useEnvironmentsWithScope(active, AuthOrchestrationOperateScope);
  const group = members.find((t) => t?.group?.id === id)?.group;
  const first = members[0];
  const sharedProject =
    first &&
    members.every(
      (t) => t?.environmentId === first.environmentId && t.projectId === first.projectId,
    );
  const project = useProject(sharedProject ? first : null);
  const sameCheckout =
    sharedProject &&
    members.every((t) => t?.worktreePath === first.worktreePath && t?.branch === first.branch);
  const cwd = (sameCheckout ? first.worktreePath : null) ?? project?.workspaceRoot ?? null;
  return { ...saved, members: participants, project, group, target, cwd, visible, allowed };
}

type GroupConversation = ReturnType<typeof useGroupConversation>;
type ConversationProps = { chat: GroupConversation };

export function GroupChatView({ chat: saved }: { chat: Group.Chat }) {
  const gt = useGT();
  const chat = useGroupConversation(saved);
  const { target: ref, members, group, visible, allowed, project } = chat;
  const editable = !chat.ended && members.every((m) => allowed.has(m.environmentId));
  const rename = group && (() => openThreadGroupDialog({ kind: "rename", group }));
  const [store] = useState(createChatCanvasStore);
  const [handle] = useState(PopoverCreateHandle);
  const anchor = useRef<HTMLDivElement>(null);
  return (
    <SidebarInset role="main" className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      <ChatCanvas
        store={store}
        threadRef={ref}
        header={
          <WorkspacePageHeader data-chat-header electron={isElectron}>
            <ChatHeader
              activeThreadEnvironmentId={chat.environmentId}
              activeThreadId={ref.threadId}
              activeThreadTitle={chat.name}
              isServerThread={false}
              titleIcon={
                <MessagesSquareIcon
                  aria-hidden
                  className="me-1.5 size-4 shrink-0 text-info-foreground"
                />
              }
              titleDialog={editable && rename ? { label: gt`Edit group`, open: rename } : undefined}
              activeProject={project}
              parentThreadLink={null}
              rightPanelOpen={false}
            />
            <div ref={anchor} className="[-webkit-app-region:no-drag]">
              <DetailsToggle threadRef={ref} handle={handle} />
            </div>
          </WorkspacePageHeader>
        }
        rightPanelOpen={false}
        preview={null}
        composerOverlayElement={null}
      >
        <Conversation key={chat.id} chat={chat} />
        <ThreadDetailsCard
          threadRef={ref}
          anchor={anchor}
          handle={handle}
          contentKey={`${chat.id}:${visible.context}:${visible.usage}`}
        >
          {() => <GroupChatDetails chat={chat} />}
        </ThreadDetailsCard>
      </ChatCanvas>
      <ExpandedImageDialogHost threadKey={chat.id} />
    </SidebarInset>
  );
}

function DetailsToggle(
  props: Pick<React.ComponentProps<typeof ThreadDetailsCard>, "threadRef" | "handle">,
) {
  const { threadRef: target, handle } = props;
  const mode = useChatCanvas()?.detailsCardPlacement ? "inline" : "popover";
  const panelOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, target, mode),
  );
  return (
    <PanelLayoutControls
      showTerminalControl={false}
      showRightPanelControl={false}
      threadPanelPresentation={mode}
      threadPanelOpen={panelOpen}
      threadPanelPopoverHandle={handle}
      onToggleThreadPanel={() => useRightPanelStore.getState().toggleThreadPanel(target, mode)}
    />
  );
}

type MessageEntry = Extract<TimelineEntry, { kind: "message" }>;
function Conversation({ chat }: ConversationProps) {
  const gt = useGT();
  const { focused, visible } = useSyncExternalStore(subscribeDocumentActivity, getDocumentActivity);
  const localComposer = useRef<ChatComposerHandle>(null);
  const composer = useComposerHandleContext() ?? localComposer;
  const { id, read = 0, messages, allowed, target, pending, ended } = chat;
  const canSend = !ended && allowed.size > 0;
  const count = messages.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist the read cursor only for a focused conversation.
  useEffect(() => {
    if (visible && focused && read < count)
      void Group.updateChat(id, (c) => ((c.read ?? 0) < count ? { ...c, read: count } : undefined));
  }, [id, count, read, visible, focused]);
  const urls = Storage.useFileUrls(messages);
  function onFileOpen({ id, name }: Pick<ChatAttachment, "id" | "name">) {
    const href = urls.get(id);
    if (href) Object.assign(document.createElement("a"), { href, download: name }).click();
  }
  const [entryCache] = useState(() => new WeakMap<Group.Chat["messages"][number], MessageEntry>());
  const byHandle = new Map(Array.from(chat.roster.values(), (m) => [m.handle, m] as const));
  const entries = Group.orderedMessages(messages, pending).map((line): MessageEntry => {
    const { id: messageId, author, model, attachments, createdAt, streaming = false } = line;
    const member = byHandle.get(author);
    const chatId = !ended && member && member.leftAt === undefined ? id : undefined;
    const cached = entryCache.get(line);
    if (
      cached &&
      cached.message.groupAuthor?.chatId === chatId &&
      !cached.message.attachments?.some((a) => "previewUrl" in a && a.previewUrl !== urls.get(a.id))
    )
      return cached;
    const entry: MessageEntry = {
      id: messageId,
      kind: "message",
      createdAt,
      message: {
        id: messageId,
        createdAt,
        text: line.text,
        attachments: attachments?.map((a) => ({ ...a, previewUrl: urls.get(a.id) })),
        role: author ? "assistant" : "user",
        ...(author && {
          groupAuthor: {
            name: author,
            chatId,
            model,
            accent: memberAccent(member?.accent),
            threadRef: member ? Group.memberRef(member) : null,
          },
        }),
        updatedAt: createdAt,
        streaming,
        // Each participant reply is a complete turn, even in final-answer-only mode.
        runId: author ? RunId.make(messageId) : null,
      },
    };
    if (!streaming) entryCache.set(line, entry);
    return entry;
  });
  const onExpandImage: ChatComposerProps["onExpandImage"] = (image) =>
    openExpandedImagePreview(id, image, true);
  const form = { chat, composer, entries, onFileOpen, onExpandImage };
  return (
    <MarkdownMentions value={groupMentionMarkdown(chat.roster.values())}>
      <div role="status" className="sr-only">
        {pending.length > 0 && gt`Waiting on ${{ groups: pending.map((p) => p.name).join(", ") }}`}
      </div>
      <ThreadMessageTimeline
        threadKey={scopedThreadKey(target)}
        {...(canSend && {
          onCiteAssistantText: (citation, anchor) =>
            composer.current?.citeAssistantText(citation, anchor) ?? false,
        })}
        timelineEntries={entries}
        onImageExpand={onExpandImage}
        onFileOpen={onFileOpen}
      >
        {(timeline) =>
          ended ? (
            <p className="p-4 text-center text-sm text-muted-foreground">
              <T>This group chat has ended.</T>
            </p>
          ) : canSend ? (
            <Composer {...form} timeline={timeline} />
          ) : null
        }
      </ThreadMessageTimeline>
    </MarkdownMentions>
  );
}

type ComposerProps = ConversationProps &
  Pick<ChatComposerProps, "onExpandImage" | "onFileOpen"> & {
    composer: React.RefObject<ChatComposerHandle | null>;
    timeline: TimelineControls;
    entries: MessageEntry[];
  };
export type GroupComposerInput = ReturnType<typeof useGroupComposer>["input"];

function useGroupComposer(props: ComposerProps) {
  const { composer, chat, entries, timeline, onFileOpen, onExpandImage } = props;
  const { scrollToEnd, ...scrollKeys } = timeline;
  const { members: participants, target, allowed } = chat;
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const prompt = useRef("");
  const [busy, setBusy] = useState(false);
  const draft = useComposerThreadDraft(target);
  Storage.useDraftFiles(target, draft.files);
  function groupText({ prompt, threadContexts }: Pick<typeof draft, "prompt" | "threadContexts">) {
    return replaceComposerContextReferences(renderAssistantCitationsAsText(prompt), (ref) => {
      if (ref.kind === "file" || ref.kind === "image") return "";
      if (ref.kind !== "thread") return ref.label;
      const record = threadContexts.find((r) => r.contextId === ref.contextId);
      if (!record) return ref.label;
      const member = Group.activeMember(chat, record);
      return member ? "@" + member.handle : formatThreadLink(record, record.title);
    });
  }
  // Scope workspace suggestions to the first recipient without moving the group draft.
  const preview = Group.expandEveryone(participants, groupText(draft));
  const recipients = Group.mentionedMembers(participants, preview);
  const { environmentId, thread } = recipients[0] ?? participants[0]!;
  const project = useProject(thread);
  const cwd = thread?.worktreePath ?? project?.workspaceRoot ?? null;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const focus = useComposerFocus(composer);
  const running = chat.pending.length > 0;
  function showError(title: string | null) {
    if (title) toastManager.add({ type: "error", title });
  }
  async function submit(event?: { preventDefault(): void }) {
    event?.preventDefault();
    const key = composerTargetKey(target);
    const isCurrent = () => composer.current?.getAttachmentTargetKey() === key;
    const context = !busy && isCurrent() && composer.current?.getSendContext();
    if (!context) return;
    const value = Group.expandEveryone(participants, groupText(context)).trim();
    const files = [...context.images, ...context.files];
    if (!value && !files.length) return;
    const ids: string[] = [];
    let attachments: ChatAttachment[] = [];
    let sent = false;
    const send = async () => {
      const uploads = new Map<EnvironmentId, ChatAttachment[]>();
      if (files.length) {
        const targets =
          value === preview ? recipients : Group.mentionedMembers(participants, value);
        const hosts = new Set(targets.map((m) => m.environmentId));
        const batches = Array.from(hosts, (environmentId) => {
          const images = files.map((file) => ({ ...file, id: randomUUID() }));
          for (const image of images) {
            ids.push(image.id);
            Queue.startAttachmentUpload({ environmentId, image });
          }
          return { environmentId, images };
        });
        if (ids.length) await Queue.awaitAttachmentUploads(ids);
        for (const batch of batches) {
          const ready = Queue.getUploadedAttachments(batch);
          if (!ready) return showError(gt`Retry or remove failed uploads before sending.`);
          uploads.set(batch.environmentId, ready);
        }
        attachments = await Storage.storeFiles(files);
      }
      sent = await Group.postMessage(chat.id, value, { attachments, uploads });
      if (!sent) return;
      const store = useComposerDraftStore.getState();
      const current = store.getComposerDraft(target);
      if (
        current?.prompt === context.prompt &&
        current.images === context.images &&
        current.files === context.files
      ) {
        store.clearComposerContent(target);
        Queue.releaseDraftAttachments(files);
        prompt.current = "";
        if (isCurrent()) composer.current?.resetCursorState({ prompt: "", cursor: 0 });
        for (const image of context.images) URL.revokeObjectURL(image.previewUrl);
      }
      scrollToEnd();
    };
    setBusy(true);
    await send().catch(() => showError(gt`Group chat request failed`));
    if (!sent) void Storage.deleteFiles(attachments.map((f) => f.id));
    for (const id of ids) (sent ? Queue.clearUploadState : Queue.releaseAttachmentUpload)(id);
    setBusy(false);
    if (isCurrent()) focus.scheduleComposerFocus();
  }
  const input = {
    groupChat: {
      name: chat.name,
      participants: participants.map((m) => ({
        type: "thread",
        id: "group:" + m.handle,
        thread: m.ref,
        label: m.handle,
        description: m.label ?? "",
      })),
    },
    bannerItems: (chat.failed ?? []).map((turn) => ({
      id: turn.messageId,
      variant: "error",
      icon: <GroupMemberIcon threadRef={turn} />,
      title: turn.name,
      description: gt`Group chat request failed`,
      dismissLabel: gt`Dismiss`,
      onDismiss: () => Group.retryDelivery(chat.id, turn.messageId, true),
      actions: (
        <Button
          disabled={!allowed.has(turn.environmentId)}
          size="xs"
          variant="ghost"
          onClick={() => Group.retryDelivery(chat.id, turn.messageId)}
        >
          <T>Retry</T>
        </Button>
      ),
    })),
    ...scrollKeys,
    ...focus,
    canOperateThread: allowed.size > 0,
    attachmentUploadsCapabilityKnown: true,
    supportsAttachmentUploads: true,
    supportsQuestionAttachments: false,
    projectSelectionRequired: false,
    canResume: false,
    canSteer: false,
    isPreparingWorktree: false,
    resumeCompactionTokens: null,
    keepFullHistory: false,
    compactThreadUnavailable: true,
    compactDisabled: true,
    terminalOpen: false,
    maxFileAttachmentBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    routeThreadRef: target,
    routeKind: "server",
    activeThreadId: target.threadId,
    composerDraftTarget: target,
    // Runs, approvals and model changes belong to the individual participants.
    activeThreadRuns: [],
    pendingApprovals: [],
    pendingUserInputs: [],
    activePendingIsResponding: false,
    editingQueuedAttachments: null,
    multipleModelSelections: null,
    lockedProvider: null,
    environmentUnavailable: null,
    phase: running ? "running" : "ready",
    environmentId,
    readPromptHistory: () => ({
      entries: buildComposerPromptHistoryEntries(entries.map((e) => e.message)),
      earlier: null,
    }),
    canInterrupt: running,
    isSendBusy: busy,
    runtimeMode: thread?.runtimeMode ?? "full-access",
    providerStatuses: [...resolveProvidersForCwd(providers, cwd)],
    activeProjectDefaultModelSelection: project?.defaultModelSelection,
    activeThreadModelSelection: thread?.modelSelection,
    activeProjectId: thread?.projectId ?? null,
    resolvedTheme,
    settings: useEnvironmentSettings(environmentId),
    keybindings: useAtomValue(primaryServerKeybindingsAtom),
    getShortcutContext: () => ({ composerFocus: true, editableFocus: true, turnRunning: running }),
    gitCwd: cwd,
    pullRequestProjectId: thread?.projectId ?? null,
    pullRequestRepository: sourceControlClients.repositorySelector(project?.repositoryIdentity),
    threadPullRequests: thread?.pullRequests,
    promptRef: prompt,
    composerImagesRef: useRef([]),
    composerFilesRef: useRef([]),
    composerTerminalContextsRef: useRef([]),
    composerRef: composer,
    onSend: submit,
    onInterrupt: () => Group.stopChat(chat.id),
    setThreadError: (_, error) => showError(error),
    onFileOpen,
    onExpandImage,
  } satisfies Partial<ChatComposerProps> & { groupChat: GroupChatMenu };
  return { input, recipients, preview, draft };
}

function Composer(props: ComposerProps) {
  const { input, recipients, preview, draft } = useGroupComposer(props);
  const gt = useGT();
  return (
    <div className="chat-composer-lane pt-1.5 pb-4 sm:pt-2 sm:pb-5">
      {draft.prompt.trim() && (
        <div
          className="flex flex-wrap items-center gap-1 px-3 pb-1.5 text-xs text-muted-foreground"
          role="status"
        >
          {recipients.length ? (
            <span className="sr-only">
              {gt`To ${{ names: recipients.map((m) => m.handle).join(", ") }}`}
            </span>
          ) : (
            <T>No agents will reply</T>
          )}
          {recipients.map((m) => (
            <RecipientChip key={m.handle} member={m} chat={props.chat} length={preview.length} />
          ))}
        </div>
      )}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <ChatComposer {...input} />
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}

const accents = [
  "[--speaker:var(--color-sky-500)]",
  "[--speaker:var(--color-violet-500)]",
  "[--speaker:var(--color-teal-500)]",
  "[--speaker:var(--color-amber-500)]",
  "[--speaker:var(--color-rose-500)]",
  "[--speaker:var(--color-lime-500)]",
];

function memberAccent(index = -1) {
  return accents[index % accents.length] ?? "[--speaker:var(--muted-foreground)]";
}

function GroupChatDetails({ chat }: ConversationProps) {
  const usage = new Map<string, number>();
  if (chat.visible.usage)
    for (const { author, tokens } of chat.messages)
      if (tokens) usage.set(author, (usage.get(author) ?? 0) + tokens);
  const environments = groupBy(chat.members, (m) => m.environmentId);
  return (
    <>
      {Object.values(environments).map((rows) => (
        <EnvironmentDetails key={rows[0].environmentId} chat={chat} members={rows} usage={usage} />
      ))}
      <ChatSwitcher chat={chat} />
    </>
  );
}

function EnvironmentDetails(
  props: ConversationProps &
    Pick<GroupConversation, "members"> & { usage: ReadonlyMap<string, number> },
) {
  const { chat, members, usage } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const composer = useComposerHandleContext();
  const { visible, allowed, cwd } = chat;
  const { environmentId, label: machine } = members[0]!;
  const label = members.length < chat.members.length ? machine : null;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const sources = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.usageLimitSources,
  );
  const instances = new Map<ProviderInstanceId, string | null>();
  const canEdit = !chat.ended && allowed.has(environmentId);
  const rows = members.map(({ id, handle, accent, ref, thread: member }) => {
    const tokens = usage.get(handle) ?? 0;
    const selection = member?.modelSelection;
    const instance = member?.runtime?.providerInstanceId ?? selection?.instanceId;
    const provider = providers.find((p) => p.instanceId === instance);
    const editable =
      canEdit && provider && member?.group?.id === chat.id && instance === selection?.instanceId;
    const model = !editable && provider?.models.find((m) => m.slug === selection?.model);
    const name = model
      ? getTriggerDisplayModelName(model, provider?.driver)
      : !editable && selection && Model.formatModelSlugName(selection.model);
    if (visible.usage && instance) {
      const slug = selection?.instanceId === instance ? selection.model : null;
      instances.set(
        instance,
        instances.has(instance) && instances.get(instance) !== slug ? null : slug,
      );
    }
    const turn = Group.pendingFor(chat, ref);
    const link = { to: "/$environmentId/$threadId" as const, params: ref, "aria-label": handle };
    const action = chat.ended
      ? { render: <Link {...link} /> }
      : {
          "aria-label": gt`Mention ${{ handle }}`,
          onClick: () => mentionParticipant(composer, chat.id, ref),
        };
    return (
      <ThreadDetailsSection
        key={id}
        headingId={`group-member-${environmentId}-${id}`}
        title={handle}
        showHeading={false}
      >
        <div
          className={
            memberAccent(accent) +
            " flex flex-wrap items-center rounded-lg bg-(--speaker)/7 dark:bg-(--speaker)/10"
          }
        >
          <ThreadDetailsControl className="min-w-0 flex-1" {...action}>
            <GroupMemberIdentity threadRef={ref} handle={handle} compact />
          </ThreadDetailsControl>
          {!chat.ended && (
            <Link className="p-1.5 text-muted-foreground hover:text-foreground" {...link}>
              <ArrowUpRightIcon className="size-3.5" />
            </Link>
          )}
          {(turn || label) && (
            <div className="flex w-full items-center gap-1 px-2.5 text-xs text-muted-foreground">
              {label && <span className="truncate">{label}</span>}
              {turn && <GroupTurnActivity chatId={chat.id} turn={turn} />}
            </div>
          )}
        </div>
        {editable ? (
          <MemberModelPicker member={member} provider={provider} />
        ) : (
          name && (
            <div className="flex items-center gap-2 px-2.5 pb-1 text-xs text-muted-foreground">
              <MessagesSquareIcon className="size-4 shrink-0" />
              <span className="truncate">{name}</span>
            </div>
          )
        )}
        {tokens > 0 && (
          <dl className="flex flex-wrap justify-between gap-x-2 px-2.5 pt-1 text-xs text-muted-foreground">
            <dt>{gt`Group chat`}</dt>
            <dd>{gt`${{ usedTokens: tokens.toLocaleString(locale) }} tokens used`}</dd>
          </dl>
        )}
        {visible.context && member?.activeProviderThreadId && <MemberContext target={ref} />}
      </ThreadDetailsSection>
    );
  });
  return (
    <>
      {rows}
      {Array.from(instances, ([instance, model]) => (
        <ThreadDetailsUsage
          key={instance}
          environmentId={environmentId}
          providerInstanceId={instance}
          model={model}
          sources={sources ?? []}
          cwd={cwd}
        />
      ))}
    </>
  );
}

function MemberModelPicker(props: { member: EnvironmentThreadShell; provider: ServerProvider }) {
  const { member, provider } = props;
  const { environmentId, projectId, modelSelection } = member;
  const project = useProject(member);
  const cwd = member.worktreePath ?? project?.workspaceRoot ?? null;
  const settings = useEnvironmentSettings(environmentId);
  const providers = resolveProvidersForCwd([provider], cwd);
  const applyPick = useApplyThreadModelPick();
  const [saving, save] = useTransition();
  const { instanceId, model } = modelSelection;
  const models = getCustomModelOptionsByInstance(settings, providers, instanceId, model);
  // Changing provider connections needs a handoff in the individual thread.
  return (
    <ProviderModelPicker
      environmentId={environmentId}
      workspaceCwd={cwd}
      activeInstanceId={instanceId}
      model={model}
      lockedProvider={provider.driver}
      instanceEntries={providerInstanceEntriesFor(providers, settings, projectId)}
      modelOptionsByInstance={models}
      size="xs"
      popupAlign="end"
      triggerClassName="w-full max-w-none sm:max-w-none px-2.5 text-start text-muted-foreground"
      triggerSuffix={<ChevronDownIcon className="size-3.5 shrink-0" />}
      disabled={saving}
      onInstanceModelChange={(nextInstance, slug) => {
        if (saving || nextInstance !== instanceId || slug === model) return;
        const target = Group.memberRef(member);
        const store = useComposerDraftStore.getState();
        const options = store.stickyOptionsByModelByProvider[instanceId]?.[slug];
        const pick = Model.normalizeSelectionOptions(
          Model.createModelSelection(instanceId, slug, options),
          provider.driver,
          providers[0]?.models.find((m) => m.slug === slug)?.capabilities,
        );
        cancelHeldComposerSend(composerTargetKey(target));
        store.setModelSelection(target, pick, { explicit: true, replaceOptions: true });
        save(() => applyPick(target));
      }}
    />
  );
}

// Reuse the live context for both surfaces. Only fetch metadata when the local projection is stale.
const noContext = Atom.make(null);
const memberContext = Atom.family((ref: ScopedThreadRef) => {
  const shell = environmentThreadShells.quietThreadShellAtom(ref);
  const version = Atom.map(shell, (s) =>
    [s?.activeProviderThreadId, s?.latestRun?.runId, s?.latestRun?.completedAt].join(":"),
  );
  const stored = Atom.make((get) => {
    get(version);
    return Effect.promise(() => readGroupContext(ref).catch(() => null));
  });
  return Atom.make((get) => {
    const member = get(shell);
    const state = details.stateAtom(ref);
    const loaded = get.registry.getNodes().has(state) && get.once(state).status === "live";
    const projection = loaded ? get.once(details.quietThreadAtom(ref))?.projection : null;
    const latest = member?.latestRun;
    if (
      projection &&
      projection.thread.activeProviderThreadId === member?.activeProviderThreadId &&
      (!latest ||
        projection.runs.some((run) => run.id === latest.runId && run.status === latest.status))
    ) {
      const usage = groupContext(projection, get.once(details.quietVisibleTurnItemsAtom(ref)));
      if (usage) return usage;
    }
    return get(environmentQueryDataAtom(stored));
  });
});

function MemberContext({ target }: { target: ScopedThreadRef }) {
  const usage = useAtomValue(memberContext(target));
  return usage ? <ThreadDetailsContext usage={usage} /> : null;
}

function ChatSwitcher({ chat }: { chat: Group.Chat }) {
  const chats = Group.useChats();
  const navigate = useNavigate();
  const gt = useGT();
  if (chats.length < 2) return null;
  const title = gt`Group chat`;
  return (
    <div className="border-t border-border/65 px-2 py-1.5">
      <h1 className="sr-only">{title}</h1>
      <Select value={chat.id} onValueChange={(id) => id && void navigate(Group.groupChatRoute(id))}>
        <SelectTrigger variant="ghost" size="sm" aria-label={title}>
          <MessagesSquareIcon className="size-4" />
          <T>Group chats</T>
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
  );
}

function unseenLength(messages: Group.Chat["messages"], from: number) {
  let total = 0;
  for (let i = from; i < messages.length; i++) total += messages[i]!.text.length;
  return total;
}

function RecipientChip(
  props: ConversationProps & { member: GroupConversation["members"][number]; length: number },
) {
  const { chat, member, length } = props;
  const usage = useAtomValue(chat.visible.context ? memberContext(member.ref) : noContext);
  const gt = useGT();
  const { remainingTokens: remaining, usedPercentage } = usage ?? {};
  const unseen = remaining == null ? 0 : unseenLength(chat.messages, member.through ?? 0);
  const warning =
    remaining != null && ((usedPercentage ?? 0) >= 90 || (length + unseen) / 3 >= remaining / 2);
  return (
    <span
      className={
        memberAccent(member.accent) +
        " inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-(--speaker)/10 px-1.5 py-0.5 text-foreground"
      }
    >
      <GroupMemberIcon threadRef={member.ref} />
      <span className="truncate">{member.handle}</span>
      {warning && <span className="text-warning-foreground">{gt`Low context`}</span>}
    </span>
  );
}
