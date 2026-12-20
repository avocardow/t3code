import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { ProviderInstanceId } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, MessagesSquareIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { useQuietThreadProjection, useQuietThreadVisibleTurnItems } from "../state/entities";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../state/server";
import { buildThreadRouteParams } from "../threadRoutes";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "./chat/ThreadDetailsSection";
import { ThreadDetailsContext, ThreadDetailsUsage } from "./chat/ThreadDetailsUsage";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { resolveThreadDetailsVisibility } from "./chat/threadDetailsItems";
import { type Chat, groupChatRoute, useChats } from "./groupChat";
import { readGroupContext } from "./groupChatTransport";
import { Select, SelectTrigger, SelectPopup, SelectItem } from "./ui/select";

export function GroupChatDetails({
  chat,
  members,
  cwd,
}: {
  chat: Chat;
  members: readonly (EnvironmentThreadShell | undefined)[];
  cwd: string | null;
}) {
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(chat.environmentId));
  const sources = useAtomValue(
    serverEnvironment.configValueAtom(chat.environmentId),
    (config) => config?.usageLimitSources,
  );
  const instances = new Map<ProviderInstanceId, string | null>();
  const rows = chat.members.map(({ id, handle }, index) => {
    const member = members[index];
    const selection = member?.modelSelection;
    const instance = member?.runtime?.providerInstanceId ?? selection?.instanceId;
    const provider = providers.find((p) => p.instanceId === instance);
    const model = provider?.models.find((m) => m.slug === selection?.model);
    const name = model
      ? getTriggerDisplayModelName(model, provider?.driver)
      : selection
        ? formatModelSlugName(selection.model)
        : null;
    if (instance) {
      const slug = selection?.instanceId === instance ? selection.model : null;
      instances.set(
        instance,
        instances.has(instance) && instances.get(instance) !== slug ? null : slug,
      );
    }
    const ref = scopeThreadRef(chat.environmentId, id);
    return (
      <ThreadDetailsSection
        key={id}
        headingId={"group-member-" + id}
        title={handle}
        showHeading={false}
      >
        <ThreadDetailsControl
          multiline
          className="group/member"
          render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
        >
          {provider ? (
            <ProviderInstanceIcon
              driverKind={provider.driver}
              displayName={resolveProviderInstanceDisplayName(provider)}
              acpRegistryIconUrl={provider.iconUrl}
              iconClassName="size-4"
            />
          ) : (
            <MessagesSquareIcon className="size-4" />
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-foreground" dir="auto">
              {handle}
            </span>
            {name && (
              <span className="mt-0.5 block truncate text-xs font-normal text-muted-foreground">
                {name}
              </span>
            )}
          </span>
          <ArrowUpRightIcon className="size-3.5 text-muted-foreground opacity-0 group-hover/member:opacity-100 group-focus-visible/member:opacity-100" />
        </ThreadDetailsControl>
        {visible.context && member && <MemberContext member={member} />}
      </ThreadDetailsSection>
    );
  });
  return (
    <>
      {rows}
      {visible.usage &&
        Array.from(instances, ([instance, model]) => (
          <ThreadDetailsUsage
            key={instance}
            environmentId={chat.environmentId}
            providerInstanceId={instance}
            model={model}
            sources={sources ?? []}
            cwd={cwd}
          />
        ))}
      <ChatSwitcher chat={chat} />
    </>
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

function StoredContext({ member: { id, environmentId } }: { member: EnvironmentThreadShell }) {
  const [usage, setUsage] = useState<ContextWindowSnapshot | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read usage metadata when the participant has no current local timeline.
  useEffect(() => {
    let current = true;
    void readGroupContext(scopeThreadRef(environmentId, id)).then((snapshot) => {
      if (current) setUsage(snapshot);
    });
    return () => {
      current = false;
    };
  }, [environmentId, id]);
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
