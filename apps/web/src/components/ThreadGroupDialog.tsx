import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../state/session";
import { useEnvironmentIdentities } from "../state/environments";
import { PickerRowContent } from "./ui/picker-row-content";
import { GroupMemberIcon } from "./GroupMemberIdentity";
import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadGroupName, threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type { ThreadGroup } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { ListTreeIcon, MessagesSquareIcon } from "lucide-react";
import { lazy, Suspense, useState, useTransition } from "react";
import { create } from "zustand";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { Button } from "./ui/button";
import { DialogWindow } from "./DialogWindow";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";
import * as Group from "./groupChat";
import { ThreadGroupIcon } from "./ProjectFavicon";

// The full Lucide set loads only when a group is edited.
const GroupIconEditor = lazy(() => import("./ThreadGroupIconEditor"));

type Thread = EnvironmentThreadShell;
type GroupRequest =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; group: ThreadGroup };

type Request = GroupRequest | { kind: "participants"; group: ThreadGroup };
const useRequest = create<{ request: (Request & { key: string }) | null }>(() => ({
  request: null,
}));
export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request: { ...request, key: randomUUID() } });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      {request.kind === "participants" ? (
        <ParticipantPicker group={request.group} close={close} />
      ) : (
        <ThreadGroupDialog request={request} close={close} />
      )}
    </DialogWindow>
  );
}

type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly Thread[]): GroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each unsettled group that does not hold all
 * of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */
export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId)))
    return null;
  return appAtomRegistry
    .get(environmentThreadShells.listedThreadGroupsAtom)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id));
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group. Returns the changes that failed.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (
    changes: readonly GroupChange[],
    receipts?: Map<EnvironmentId, number>,
  ): Promise<readonly GroupChange[]> => {
    const moved: Thread[] = [];
    for (const { thread, group } of changes)
      if (thread.group && thread.group.id !== group?.id) moved.push(thread);
    for (const [id, threads] of threadGroups(moved)) {
      const chat = Group.activeChat(id);
      if (chat && !canRemove(chat, threads.length)) {
        toastManager.add({
          type: "error",
          title: gt`Wait for replies and keep at least two participants, or end the group chat.`,
        });
        return changes;
      }
    }
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      ),
    );
    if (receipts)
      results.forEach((result, i) => {
        if (result._tag !== "Success") return;
        const host = changes[i]!.thread.environmentId;
        receipts.set(host, Math.max(receipts.get(host) ?? 0, result.value.sequence));
      });
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
    }
    return changes.filter((_, index) => results[index]?._tag === "Failure");
  };
}

const EMPTY_THREAD_GROUPS_ATOM = Atom.make<ReadonlyArray<ThreadGroup>>(Object.freeze([]));
const ZERO_MEMBER_COUNT_ATOM = Atom.make(0);

const visibleThreadsAtom = Atom.make((get) =>
  filterVisibleThreadListThreads(get(environmentThreadShells.threadShellsAtom), {
    delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom),
  }),
);

const visibleGroupMemberCountAtom = Atom.family((groupId: string) =>
  Atom.make(
    (get) => get(visibleThreadsAtom).filter((thread) => thread.group?.id === groupId).length,
  ),
);

function ThreadGroupDialog({ request, close }: { request: GroupRequest; close: () => void }) {
  const gt = useGT();
  const groups = useAtomValue(
    request.kind === "add"
      ? environmentThreadShells.listedThreadGroupsAtom
      : EMPTY_THREAD_GROUPS_ATOM,
  );
  const memberCount = useAtomValue(
    request.kind === "rename"
      ? visibleGroupMemberCountAtom(request.group.id)
      : ZERO_MEMBER_COUNT_ATOM,
  );
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The heading may miss the icon when a filter hides the member that holds it.
  const [icon, setIcon] = useState<ThreadGroup["icon"] | null>(() =>
    request.kind === "rename"
      ? (request.group.icon ??
        readThreadShells().find(
          (thread) => thread.group?.id === request.group.id && thread.group.icon,
        )?.group?.icon)
      : undefined,
  );
  const [busy, setBusy] = useState(false);
  // After a partial failure, retry only the threads that did not move: the moved ones no longer
  // match their snapshot group, so resending them would fail the server's membership check.
  const [pendingThreads, setPendingThreads] = useState(
    request.kind === "add" ? request.threads : [],
  );
  const setGroups = useSetThreadGroups();
  const removing = request.kind === "dissolve";
  const groupName = threadGroupName(name);
  // Match only offered groups so typing a name cannot silently reopen a settled group.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.name.toLowerCase() === groupName?.toLowerCase())
      : undefined;

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    const targets =
      request.kind === "add"
        ? pendingThreads
        : readThreadShells().filter((thread) => thread.group?.id === request.group.id);
    const failed = await setGroups(targets.map((thread) => ({ thread, group: target })));
    if (failed.length === 0) {
      close();
      return;
    }
    setPendingThreads(failed.map((change) => change.thread));
    setBusy(false);
  };

  const title =
    request.kind === "rename" ? gt`Edit group` : removing ? gt`Ungroup threads` : gt`Add to group`;
  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (groupName === null || icon === null) return;
    void apply(
      request.kind === "rename"
        ? { id: request.group.id, name: groupName, ...(icon ? { icon } : {}) }
        : (namedGroup ?? { id: randomUUID(), name: groupName }),
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className={request.kind === "rename" ? "sm:w-[34rem]" : "sm:max-w-md"}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ListTreeIcon className="size-4" />
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : request.kind === "rename" ? (
              <DialogDescription>
                <T>Change the group's name, icon, and color.</T>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {request.kind === "rename" ? (
              <Suspense fallback={<div className="h-[34rem]" />}>
                <GroupIconEditor
                  name={name}
                  onNameChange={setName}
                  fallbackName={request.group.name}
                  icon={icon}
                  onIconChange={setIcon}
                  count={memberCount}
                />
              </Suspense>
            ) : removing ? null : (
              <Input
                aria-label={gt`Group name`}
                dir="auto"
                autoFocus
                placeholder={gt`Group name`}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      request.threads.some((t) => t.group?.id !== g.id) &&
                      g.name.toLowerCase().includes((groupName ?? "").toLowerCase()),
                  )
                  .map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      disabled={busy}
                      onClick={() => void apply(g)}
                      className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                    >
                      {Group.activeChat(g.id) ? (
                        <MessagesSquareIcon
                          role="img"
                          aria-label={gt`Group chat`}
                          className="size-4 shrink-0 text-info-foreground"
                        />
                      ) : (
                        <ThreadGroupIcon
                          icon={g.icon}
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                      )}
                      <span className="truncate" dir={textDirection(g.name)}>
                        {g.name}
                      </span>
                    </button>
                  ))}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={busy || (!removing && (groupName === null || icon === null))}
            >
              {removing
                ? title
                : request.kind === "rename"
                  ? gt`Save`
                  : namedGroup
                    ? gt`Add to group`
                    : gt`Create group`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function canRemove(chat: Group.ChatEntry, count: number) {
  return !chat.pending.length && Group.activeMembers(chat).length - count >= 2;
}

function ParticipantPicker({ group, close }: { group: ThreadGroup; close: () => void }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [busy, change] = useTransition();
  const chat = Group.useChats((chats) => chats.find((c) => c.id === group.id && !c.ended));
  const setGroups = useSetThreadGroups();
  const hosts = new Map(useEnvironmentIdentities().map((e) => [e.environmentId, e.label]));
  const threads = useAtomValue(visibleThreadsAtom);
  const allowed = useEnvironmentsWithScope(threads, AuthOrchestrationOperateScope);
  if (!chat) return null;
  const removable = canRemove(chat, 1);
  const move = (thread: Thread, group: ThreadGroup | null) =>
    change(async () => {
      await setGroups([{ thread, group }]);
    });
  const search = query.trim().toLowerCase();
  const addable = new Set([...allowed].filter(readEnvironmentThreadGroupsEnabled));
  const members: Thread[] = [];
  const available: Thread[] = [];
  for (const t of threads) {
    if (t.archivedAt !== null || (search && !t.title.toLowerCase().includes(search))) continue;
    if (t.group?.id === group.id) members.push(t);
    else if (!t.group && available.length < 100 && addable.has(t.environmentId)) available.push(t);
    if (members.length === 100) break;
  }
  const results = members.concat(available).slice(0, 100);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && close()}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Manage participants</T>
          </DialogTitle>
          <DialogDescription>
            <T>New participants receive the conversation when mentioned.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Input
            placeholder={gt`Search threads`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="mt-2 max-h-[50vh] overflow-y-auto">
            {results.map((thread) => {
              const ref = Group.memberRef(thread);
              const joined = thread.group?.id === group.id;
              return (
                <div key={scopedThreadKey(ref)} className="flex items-center gap-2 py-1.5">
                  <PickerRowContent
                    icon={<GroupMemberIcon threadRef={ref} />}
                    title={<span className="truncate text-sm">{thread.title}</span>}
                    description={
                      <span className="truncate text-xs text-muted-foreground">
                        {hosts.get(thread.environmentId)}
                      </span>
                    }
                  />
                  <Button
                    size="sm"
                    variant={joined ? "ghost" : "outline"}
                    disabled={busy || !allowed.has(thread.environmentId) || (joined && !removable)}
                    onClick={() => move(thread, joined ? null : group)}
                  >
                    {joined ? <T>Remove</T> : <T>Add</T>}
                  </Button>
                </div>
              );
            })}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button disabled={busy} onClick={close}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
