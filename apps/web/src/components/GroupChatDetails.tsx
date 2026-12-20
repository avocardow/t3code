import { mentionParticipant } from "./groupChatReply";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  AuthOrchestrationOperateScope,
  type ServerProvider,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  createModelSelection,
  normalizeSelectionOptions,
  formatModelSlugName,
} from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, ChevronDownIcon, MessagesSquareIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useComposerDraftStore, composerTargetKey } from "../composerDraftStore";
import { getCustomModelOptionsByInstance } from "../modelSelection";
import { providerInstanceEntriesFor } from "../providerInstances";
import { useEnvironmentLabel } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { useClientSettings, useEnvironmentSettings } from "../hooks/useSettings";
import {
  useProject,
  useQuietThreadProjection,
  useQuietThreadVisibleTurnItems,
} from "../state/entities";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../state/server";
import { buildThreadRouteParams } from "../threadRoutes";
import { GroupTurnActivity } from "./GroupTurnActivity";
import { GroupMemberIdentity, GroupMemberIcon } from "./GroupMemberIdentity";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
import { cancelHeldComposerSend } from "./chat/preparingComposerImages";
import { useApplyThreadModelPick } from "./chat/useApplyThreadModelPick";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "./chat/ThreadDetailsSection";
import { ThreadDetailsContext, ThreadDetailsUsage } from "./chat/ThreadDetailsUsage";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { resolveThreadDetailsVisibility } from "./chat/threadDetailsItems";
import { type Chat, type Member, groupChatRoute, useChats } from "./groupChat";
import { readGroupContext } from "./groupChatTransport";
import { Select, SelectTrigger, SelectPopup, SelectItem } from "./ui/select";

const accents = [
  "[--speaker:var(--color-sky-500)]",
  "[--speaker:var(--color-violet-500)]",
  "[--speaker:var(--color-teal-500)]",
  "[--speaker:var(--color-amber-500)]",
  "[--speaker:var(--color-rose-500)]",
  "[--speaker:var(--color-lime-500)]",
];

export function memberAccent(index: number) {
  return accents[index % accents.length] ?? "[--speaker:var(--muted-foreground)]";
}

export function GroupChatDetails({
  chat,
  members,
  cwd,
}: {
  chat: Chat;
  members: readonly (EnvironmentThreadShell | undefined)[];
  cwd: string | null;
}) {
  const environments = new Set(chat.members.map((m) => m.environmentId));
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const tokensByAuthor = new Map<string, number>();
  if (visible.usage)
    for (const { author, tokens } of chat.messages)
      if (tokens) tokensByAuthor.set(author, (tokensByAuthor.get(author) ?? 0) + tokens);
  return (
    <>
      {Array.from(environments, (environmentId) => (
        <EnvironmentDetails
          key={environmentId}
          environmentId={environmentId}
          visible={visible}
          tokensByAuthor={tokensByAuthor}
          mixed={environments.size > 1}
          chat={chat}
          members={members}
          cwd={cwd}
        />
      ))}
      <ChatSwitcher chat={chat} />
    </>
  );
}

function EnvironmentDetails({
  visible,
  tokensByAuthor,
  environmentId,
  mixed,
  chat,
  members,
  cwd,
}: Parameters<typeof GroupChatDetails>[0] & {
  environmentId: Chat["environmentId"];
  mixed: boolean;
  visible: ReturnType<typeof resolveThreadDetailsVisibility>;
  tokensByAuthor: ReadonlyMap<string, number>;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const label = useEnvironmentLabel(mixed ? environmentId : null);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const sources = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.usageLimitSources,
  );
  const instances = new Map<ProviderInstanceId, string | null>();
  const rows = chat.members.map(({ id, handle, environmentId: host }, index) => {
    if (host !== environmentId) return null;
    const member = members[index];
    const tokens = tokensByAuthor.get(handle) ?? 0;
    const selection = member?.modelSelection;
    const instance = member?.runtime?.providerInstanceId ?? selection?.instanceId;
    const provider = providers.find((p) => p.instanceId === instance);
    const model = provider?.models.find((m) => m.slug === selection?.model);
    const name = model
      ? getTriggerDisplayModelName(model, provider?.driver)
      : selection
        ? formatModelSlugName(selection.model)
        : null;
    if (visible.usage && instance) {
      const slug = selection?.instanceId === instance ? selection.model : null;
      instances.set(
        instance,
        instances.has(instance) && instances.get(instance) !== slug ? null : slug,
      );
    }
    const ref = scopeThreadRef(environmentId, id);
    const turn = chat.pending.find((p) => p.threadId === id && p.environmentId === environmentId);
    return (
      <ThreadDetailsSection
        key={environmentId + ":" + id}
        headingId={"group-member-" + environmentId + "-" + id}
        title={handle}
        showHeading={false}
      >
        <div
          className={
            memberAccent(chat.members[index]?.accent ?? index) +
            " flex flex-wrap items-center rounded-lg bg-(--speaker)/7 dark:bg-(--speaker)/10"
          }
        >
          <ThreadDetailsControl
            className="min-w-0 flex-1"
            render={
              chat.ended ? (
                <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />
              ) : (
                <button
                  type="button"
                  aria-label={gt`Mention ${{ handle }}`}
                  onClick={() => mentionParticipant(chat.id, handle)}
                />
              )
            }
          >
            <GroupMemberIdentity threadRef={ref} handle={handle} compact />
          </ThreadDetailsControl>
          {!chat.ended && (
            <Link
              className="p-1.5 text-muted-foreground hover:text-foreground"
              aria-label={handle}
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(ref)}
            >
              <ArrowUpRightIcon className="size-3.5" />
            </Link>
          )}
          {(turn || label) && (
            <div className="flex w-full items-center gap-1 px-2.5 text-xs text-muted-foreground">
              {label && <span className="truncate">{label}</span>}
              {turn && (
                <GroupTurnActivity
                  chatId={chat.id}
                  thread={ref}
                  messageId={turn.messageId}
                  name={handle}
                />
              )}
            </div>
          )}
        </div>
        {member &&
        provider &&
        canOperate &&
        !chat.ended &&
        member.group?.id === chat.id &&
        instance === selection?.instanceId ? (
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
          <div className="px-2.5 pt-1 text-xs text-muted-foreground">{gt`Group tokens: ${{ count: tokens.toLocaleString() }}`}</div>
        )}
        {visible.context && member && <MemberContext member={member} />}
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

function MemberModelPicker({
  member,
  provider,
}: {
  member: EnvironmentThreadShell;
  provider: ServerProvider;
}) {
  const { environmentId, projectId, modelSelection } = member;
  const project = useProject({ environmentId, projectId });
  const cwd = member.worktreePath ?? project?.workspaceRoot ?? null;
  const settings = useEnvironmentSettings(environmentId);
  const providers = resolveProvidersForCwd([provider], cwd);
  const applyPick = useApplyThreadModelPick();
  const [saving, setSaving] = useState(false);
  const { instanceId, model } = modelSelection;
  // Changing provider connections needs a handoff in the individual thread.
  return (
    <ProviderModelPicker
      environmentId={environmentId}
      workspaceCwd={cwd}
      activeInstanceId={instanceId}
      model={model}
      lockedProvider={provider.driver}
      instanceEntries={providerInstanceEntriesFor(providers, settings, projectId)}
      modelOptionsByInstance={getCustomModelOptionsByInstance(
        settings,
        providers,
        instanceId,
        model,
      )}
      size="xs"
      popupAlign="end"
      triggerClassName="w-full max-w-none sm:max-w-none px-2.5 text-start text-muted-foreground"
      triggerSuffix={<ChevronDownIcon className="size-3.5 shrink-0" />}
      disabled={saving}
      onInstanceModelChange={async (nextInstance, slug) => {
        if (saving || nextInstance !== instanceId || slug === model) return;
        const target = scopeThreadRef(environmentId, member.id);
        const store = useComposerDraftStore.getState();
        const options = store.stickyOptionsByModelByProvider[instanceId]?.[slug];
        const pick = normalizeSelectionOptions(
          createModelSelection(instanceId, slug, options),
          provider.driver,
          providers[0]?.models.find((m) => m.slug === slug)?.capabilities,
        );
        cancelHeldComposerSend(composerTargetKey(target));
        store.setModelSelection(target, pick, { explicit: true, replaceOptions: true });
        setSaving(true);
        try {
          await applyPick(target);
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}

function MemberContext({ member }: { member: EnvironmentThreadShell }) {
  const ref = scopeThreadRef(member.environmentId, member.id);
  const projection = useQuietThreadProjection(ref)?.projection;
  const items = useQuietThreadVisibleTurnItems(ref);
  const active = projection?.providerThreads.find(
    (p) => p.id === projection.thread.activeProviderThreadId,
  );
  const latest = member.latestRun;
  const current =
    !latest ||
    projection?.runs.some((run) => run.id === latest.runId && run.status === latest.status);
  const usage =
    current && projection && active?.id === member.activeProviderThreadId
      ? deriveLatestContextWindowSnapshot(
          items,
          latestProviderTurnTokenUsage(keptProviderTurns(projection), projection, active),
          active,
        )
      : null;
  if (usage) return <ThreadDetailsContext usage={usage} />;
  if (!member.activeProviderThreadId) return null;
  return (
    <StoredContext
      key={[member.activeProviderThreadId, latest?.runId, latest?.completedAt].join(":")}
      member={member}
    />
  );
}

function useStoredContext(
  { id, environmentId }: Pick<Member, "id" | "environmentId">,
  enabled = true,
) {
  const [usage, setUsage] = useState<ContextWindowSnapshot | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read context metadata for a participant without opening its private timeline.
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void readGroupContext(scopeThreadRef(environmentId, id))
      .then((snapshot) => {
        if (current) setUsage(snapshot);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [enabled, environmentId, id]);
  return usage;
}

function StoredContext({ member }: { member: EnvironmentThreadShell }) {
  const usage = useStoredContext(member);
  return usage ? <ThreadDetailsContext usage={usage} /> : null;
}

function ChatSwitcher({ chat }: { chat: Chat }) {
  const chats = useChats();
  const navigate = useNavigate();
  const gt = useGT();
  if (chats.length < 2) return null;
  return (
    <>
      <h1 className="sr-only">
        <T>Group chat</T>
      </h1>
      <div className="border-t border-border/65 px-2 py-1.5">
        <Select
          value={chat.id}
          onValueChange={(id) => {
            if (id) void navigate(groupChatRoute(id));
          }}
        >
          <SelectTrigger variant="ghost" size="sm" aria-label={gt`Switch group chat`}>
            <span className="flex items-center gap-2">
              <MessagesSquareIcon className="size-4" />
              <T>Group chats</T>
            </span>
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

function unseenLength(messages: Chat["messages"], from: number) {
  let total = 0;
  for (let i = from; i < messages.length; i++) total += messages[i]!.text.length;
  return total;
}

export function RecipientChip({
  chat,
  member,
  length,
}: {
  chat: Chat;
  member: Member;
  length: number;
}) {
  const ref = scopeThreadRef(member.environmentId, member.id);

  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const usage = useStoredContext(member, visible.context);
  const gt = useGT();
  const unseen = visible.context ? unseenLength(chat.messages, member.through ?? 0) : 0;
  const chars = length + unseen;
  const warning =
    visible.context &&
    usage?.remainingTokens != null &&
    (chars / 3 >= usage.remainingTokens / 2 || (usage.usedPercentage ?? 0) >= 90);
  return (
    <span
      className={
        memberAccent(member.accent ?? chat.members.indexOf(member)) +
        " inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-(--speaker)/10 px-1.5 py-0.5 text-foreground"
      }
    >
      <GroupMemberIcon threadRef={ref} />
      <span className="truncate">{member.handle}</span>
      {warning && <span className="text-warning-foreground">{gt`Low context`}</span>}
    </span>
  );
}
