import { threadKey } from "@t3tools/client-runtime/state/entities";
import { filter } from "effect/Array";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { omit, pick } from "effect/Struct";
import { markdownLinkExclusionRanges } from "@t3tools/shared/composerContextReferences";
import { shellSnapshotSequence, threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type MessageId,
  type ChatAttachment,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { Effect } from "effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { ChatMessage, Thread } from "../types";
import { editChat, loadChat, loadChats, memberRef, useChats } from "./groupChatStorage";
import { downloadPlanAsTextFile } from "../proposedPlan";
import { newMessageId } from "../lib/utils";
import { readThreadShell } from "../state/entities";
import { environmentShell, liveShellEnvironmentIdsAtom } from "../state/shell";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { readEnvironmentScope } from "../state/session";
import { cancelGroupTurn, readGroupTurn, sendGroupTurn, type TurnRef } from "./groupChatTransport";
import { toastManager } from "./ui/toast";

export { memberRef, useChats };

export type Member = {
  environmentId: EnvironmentId;
  id: ThreadId;
  handle: string;
  accent?: number | undefined;
  received?: boolean;
  leftAt?: number;
  through?: number;
  providerThreadId?: string | undefined;
  lastRunId?: string;
};
export type GroupTurn = TurnRef & { name: string };
type Delivery = GroupTurn & {
  createdAt?: string;
  position?: number;
  attachments?: readonly ChatAttachment[] | undefined;
  from?: number | undefined;
  queued?: boolean;
  remaining: number;
  through: number;
};
type GroupResult = Awaited<ReturnType<typeof readGroupTurn>>;
type Answer = Extract<GroupResult, { status: "done" }>;
type GroupMessage = Pick<ChatMessage, "id" | "createdAt" | "text" | "attachments"> &
  Partial<Pick<Answer, "providerThreadId" | "tokens" | "model">> & {
    position: number;
    author: string;
  };
type ChatOptions = { name: string; muted?: boolean; replyLimit?: number };
export type Chat = ChatOptions & {
  id: string;
  environmentId: EnvironmentId;
  ended: boolean;
  roster: ReadonlyMap<string, Member>;
  membership?: ReadonlyMap<EnvironmentId, number>;
  messages: GroupMessage[];
  pending: Delivery[];
  failed?: Delivery[];
  read?: number;
  nextPosition?: number;
};

export type ChatEntry = Chat | (Omit<Chat, "messages"> & { count: number; messages?: never });
export const messageCount = (chat: ChatEntry) =>
  chat.messages ? chat.messages.length : chat.count;

export const groupChatRoute = (chatId: string) => ({
  to: "/group-chat/$chatId" as const,
  params: { chatId },
});
export function activeChat(id: string) {
  return useChats.getState().find((chat) => chat.id === id && !chat.ended);
}

export function setChatOptions(id: string, options: Partial<ChatOptions>) {
  if (activeChat(id)) void updateChat(id, (chat) => ({ ...chat, ...options })).catch(reportFailure);
}

export function updateChat(id: string, change: (chat: ChatEntry) => ChatEntry | undefined) {
  return editChat(id, (chat) => chat && change(chat), false);
}

export function orderedMessages(saved: Chat["messages"], pending: Delivery[] = []) {
  const messages: (GroupMessage & { streaming?: true })[] = saved.slice();
  for (const { messageId: id, name: author, position = messages.length, createdAt = "" } of pending)
    messages.push({ id, author, position, createdAt, text: "", streaming: true });
  return messages.sort((a, b) => a.position - b.position);
}

export async function exportChat(id: string) {
  const chat = await loadChat(id).catch(reportFailure);
  if (!chat) return;
  const { name, messages } = chat;
  const sections = orderedMessages(messages).map(({ author, createdAt, text, attachments }) => {
    const files = attachments?.map((a) => a.name) ?? [];
    return ["## " + (author || "Human"), createdAt, text, ...files].filter(Boolean).join("\n\n");
  });
  const filename = name.replace(/[^\p{L}\p{N} _-]/gu, "_") + ".md";
  downloadPlanAsTextFile(filename, ["# " + name, ...sections].join("\n\n"));
}

type Participant = Pick<Thread, "environmentId" | "id" | "title">;
export const activeMembers = ({ roster }: ChatEntry) =>
  filter(roster.values(), (m) => m.leftAt === undefined);

export function activeMember(chat: ChatEntry, ref: ScopedThreadRef) {
  const member = chat.roster.get(threadKey(ref));
  return member?.leftAt === undefined ? member : undefined;
}

function participants(threads: readonly Participant[], chat?: ChatEntry) {
  const roster = new Map(chat?.roster);
  const handles = new Set(["Human", "everyone", ...Array.from(roster.values(), (m) => m.handle)]);
  for (const thread of threads) {
    const key = threadKey(memberRef(thread));
    const member = roster.get(key);
    if (member) {
      if (member.leftAt !== undefined)
        roster.set(key, omit(member, ["leftAt", "received", "lastRunId"]));
      continue;
    }
    const { environmentId, id, title } = thread;
    const name = title.trim().replace(/\s+/gu, " ") || id;
    let handle = name;
    for (let n = 2; handles.has(handle); n++) handle = name + " (" + n + ")";
    handles.add(handle);
    roster.set(key, { environmentId, id, handle, accent: roster.size });
  }
  return roster;
}

type Membership = {
  sequences: ReadonlyMap<EnvironmentId, number>;
  joined: Participant[];
  left: Member[];
  name?: string | undefined;
};

export function reconcileParticipants(id: string, change: Membership) {
  return updateChat(id, (chat) => {
    if (chat.ended) return;
    const membership = new Map(chat.membership);
    // A different window can have committed a newer shell snapshot while we waited for IndexedDB.
    for (const [host, sequence] of change.sequences) {
      if ((membership.get(host) ?? -1) > sequence) return;
      membership.set(host, sequence);
    }
    const roster = participants(change.joined, chat);
    for (const ref of change.left) {
      const key = threadKey(memberRef(ref));
      const member = roster.get(key);
      if (member && member.leftAt === undefined)
        roster.set(key, { ...member, leftAt: messageCount(chat) });
    }
    const next = { ...chat, roster, membership, name: change.name ?? chat.name };
    if (!change.left.length) return next;
    const keep = (turn: Delivery) => activeMember(next, turn);
    return { ...next, pending: chat.pending.filter(keep), failed: chat.failed?.filter(keep) ?? [] };
  });
}

export function registerChat(
  group: ThreadGroup,
  threads: readonly Participant[],
  membership = new Map<EnvironmentId, number>(),
) {
  const { id, name } = group;
  return editChat(id, (current) => {
    if (current) return;
    const { environmentId } = threads[0]!;
    const roster = participants(threads);
    return { id, name, environmentId, roster, membership, ended: false, messages: [], pending: [] };
  });
}

function unseenMessages(
  chat: Chat,
  member: Member,
  through = chat.messages.length,
  from = member.through ?? 0,
) {
  const providerThreadId = readThreadShell(memberRef(member))?.activeProviderThreadId ?? undefined;
  let messages: GroupMessage[];
  if (providerThreadId && member.providerThreadId === providerThreadId) {
    messages = [];
    for (let i = from; i < through && i < chat.messages.length; i++) {
      const m = chat.messages[i]!;
      if (m.author !== member.handle || m.providerThreadId !== providerThreadId) messages.push(m);
    }
  } else {
    messages = through === chat.messages.length ? chat.messages : chat.messages.slice(0, through);
  }
  return { messages, through, providerThreadId };
}

function transcript(messages: Chat["messages"]) {
  return messages
    .map(({ author, text, attachments }) => {
      const files = attachments?.map((a) => "[" + a.name + "]") ?? [];
      return (author || "Human") + ": " + [text, ...files].filter(Boolean).join(" ");
    })
    .join("\n\n");
}

function archivedThrough(chat: ChatEntry, member: Member) {
  return member.leftAt ?? (chat.ended ? messageCount(chat) : undefined);
}

type History = (Pick<Chat, "id" | "name"> & ReturnType<typeof unseenMessages>)[];
export async function groupHistory(ref: ScopedThreadRef): Promise<History> {
  await loadChats().catch(reportFailure);
  const key = threadKey(ref);
  const history: History = [];
  const recipient = (entry: ChatEntry) => {
    const member = entry.roster.get(key);
    if (!member || member.received) return;
    const through = archivedThrough(entry, member);
    if (!through) return;
    if (member.through !== through || !member.providerThreadId) return member;
    if (member.providerThreadId !== readThreadShell(ref)?.activeProviderThreadId) return member;
  };
  for (const entry of useChats.getState()) {
    if (!entry.messages && !recipient(entry)) continue;
    const chat = entry.messages ? entry : await loadChat(entry.id).catch(reportFailure);
    const member = chat && recipient(chat);
    if (!chat || !member) continue;
    const unseen = unseenMessages(chat, member, member.leftAt);
    if (unseen.messages.length) history.push({ id: chat.id, name: chat.name, ...unseen });
  }
  return history;
}

export function withGroupHistory(history: History, text: string) {
  if (!history.length) return text;
  const archived = history.map(
    ({ name, messages }) =>
      "Archived group chat (reference only): " + name + "\n" + transcript(messages),
  );
  return [...archived, "Current request:\n" + text].join("\n\n");
}

export async function acknowledgeHistory(history: History, ref: ScopedThreadRef) {
  const key = threadKey(ref);
  for (const { id, through, providerThreadId } of history)
    await updateChat(id, (chat) => {
      const m = chat.roster.get(key);
      if (!m || archivedThrough(chat, m) !== through) return;
      const member = { ...m, through, providerThreadId, received: true };
      return { ...chat, roster: new Map(chat.roster).set(key, member) };
    }).catch(reportFailure);
}

export const endChat = (id: string) => stopChat(id, { ended: true });

export async function stopChat(
  id: string,
  { ended = false, messageId }: { ended?: boolean; messageId?: MessageId } = {},
) {
  let targets: Delivery[] = [];
  function stop<T extends ChatEntry>(chat: T) {
    if (chat.ended) return;
    const pending = messageId ? chat.pending.filter((p) => p.messageId !== messageId) : [];
    if (!ended && pending.length === chat.pending.length) return;
    targets = messageId ? chat.pending.filter((p) => p.messageId === messageId) : chat.pending;
    return { ...chat, ended, pending };
  }
  // Only stopping one participant can unblock a queued turn that needs the transcript.
  const saved = await (messageId ? schedule(id, stop) : updateChat(id, stop)).catch(reportFailure);
  if (!saved) return false;
  await Promise.all(
    targets.filter((t) => !t.queued).map((turn) => cancelGroupTurn(turn).catch(reportFailure)),
  );
  return true;
}

async function reportFailure() {
  const m = await getMessages();
  toastManager.add({ type: "error", title: m(msg("Group chat request failed")) });
}

// Rendering, @everyone and delivery must agree on which mentions count.
export function groupMentions<M extends { handle: string }>(members: readonly M[]) {
  const sorted = members.toSorted((a, b) => b.handle.length - a.handle.length);
  return (text: string, visit: (member: M) => string | void) => {
    if (!text.includes("@")) return text;
    // Plain single-line drafts cannot contain code or links. Avoid parsing Markdown on each keystroke.
    const excluded = /^[@\p{L}\p{N}][@\p{L}\p{N} .,!?:;-]*$/u.test(text)
      ? []
      : markdownLinkExclusionRanges(text);
    let output = "",
      cursor = 0,
      end = 0;
    for (const { index } of text.matchAll(/(?<!\S)@/gu)) {
      if (
        index < end ||
        excluded.some((r) => index >= r.start && index < r.end) ||
        /^\s*>/u.test(text.slice(text.lastIndexOf("\n", index) + 1, index))
      )
        continue;
      const tail = text.slice(index + 1);
      const target = sorted.find(
        (m) => tail.startsWith(m.handle) && /^(?:$|[\s.,!?:;])/u.test(tail.slice(m.handle.length)),
      );
      if (!target) continue;
      end = index + 1 + target.handle.length;
      const replacement = visit(target);
      if (replacement === undefined) continue;
      output += text.slice(cursor, index) + replacement;
      cursor = end;
    }
    return cursor ? output + text.slice(cursor) : text;
  };
}

export function mentionedMembers<M extends Member>(members: readonly M[], text: string): M[] {
  if (!text.includes("@")) return [];
  const targets = new Set<M>();
  groupMentions(members)(text, (member) => void targets.add(member));
  return [...targets];
}

export function expandEveryone(members: Member[], text: string) {
  if (!text.includes("@everyone") || members.some((m) => m.handle === "everyone")) return text;
  const all = { handle: "everyone" };
  const handles = members.map((m) => "@" + m.handle).join(" ");
  return groupMentions([...members, all])(text, (m) => (m === all ? handles : undefined));
}

type GroupFiles = {
  attachments?: readonly ChatAttachment[];
  uploads?: ReadonlyMap<EnvironmentId, readonly ChatAttachment[]>;
};

function append(
  chat: Chat,
  text: string,
  { uploads, attachments = [] }: GroupFiles,
  sender?: Delivery,
  reply?: Answer,
) {
  const author = sender?.name ?? "";
  const members = activeMembers(chat);
  if (!sender) {
    if (!members.some(canOperate)) return void reportFailure();
    text = expandEveryone(members, text);
  }
  const targets = mentionedMembers(members, text).filter((m) => m.handle !== author);
  // Keep delivery order for context cursors, but reserve each bubble's place before replies arrive.
  let position =
    chat.nextPosition ??
    [...chat.messages, ...chat.pending, ...(chat.failed ?? [])].reduce(
      (next, item, index) => Math.max(next, (item.position ?? index) + 1),
      0,
    );
  const read = chat.read ?? chat.messages.length;
  const createdAt = new Date().toISOString();
  const message = {
    author,
    text,
    createdAt,
    ...(reply && pick(reply, ["model", "providerThreadId", "tokens"])),
    ...(attachments.length && { attachments }),
    id: sender?.messageId ?? newMessageId(),
    position: sender?.position ?? position++,
  };
  const messages = [...chat.messages, message];

  // Split one allowance across all reply branches so a conversation cannot grow exponentially.
  const budget = sender?.remaining ?? targets.length + (chat.replyLimit ?? 8);
  const recipients = targets.slice(0, budget);
  const turns = recipients.map((m, index) => ({
    ...memberRef(m),
    name: m.handle,
    createdAt,
    position: position++,
    messageId: newMessageId(),
    through: messages.length,
    queued: true,
    attachments: uploads?.get(m.environmentId),
    remaining: Math.floor((budget - index - 1) / recipients.length),
  }));
  return {
    ...chat,
    messages,
    read: !sender && read === chat.messages.length ? messages.length : read,
    pending: [...chat.pending, ...turns],
    nextPosition: position,
  };
}

// Claim only the first waiting request per participant inside the cross-window transaction.
// Its prompt can now start after the previous successful request, even for rapid mentions.
async function schedule(id: string, change: (chat: Chat) => Chat | undefined) {
  const claimed: Delivery[] = [];
  const saved = await editChat(id, (current) => {
    if (!current?.messages || current.ended) return;
    const chat = change(current);
    if (!chat?.pending.some((t) => t.queued)) return chat;
    const busy = new Set<string>();
    for (const t of chat.pending) if (!t.queued) busy.add(t.name);
    const pending = chat.pending.map((turn) => {
      if (!turn.queued || busy.has(turn.name)) return turn;
      busy.add(turn.name);
      const member = activeMember(chat, turn);
      const from = member && (member.through ?? 0) < turn.through ? member.through : turn.from;
      const active = { ...turn, queued: false, from };
      claimed.push(active);
      return active;
    });
    return { ...chat, pending };
  });
  if (saved?.messages) for (const turn of claimed) void deliver(saved, turn).catch(reportFailure);
  return saved;
}

const canOperate = ({ environmentId }: { environmentId: EnvironmentId }) =>
  readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

async function deliver(chat: Chat, turn: Delivery) {
  const member = activeMember(chat, turn);
  if (!member || !canOperate(turn) || readThreadShell(turn)?.group?.id !== chat.id) {
    return finish(chat.id, turn);
  }
  const prompt = [
    "Group chat: " + chat.name + ". You are @" + turn.name + ".",
    "Only your final reply is shared. Keep private messages private. To invite a reply, mention a participant by exact name: " +
      activeMembers(chat)
        .filter((m) => m !== member)
        .map((m) => "@" + m.handle)
        .join(", ") +
      ". Otherwise omit mentions. Do not send messages through tools.",
    transcript(unseenMessages(chat, member, turn.through, turn.from ?? 0).messages),
  ].join("\n\n");
  try {
    await sendGroupTurn(turn, prompt);
    if (!activeChat(chat.id)?.pending.some((p) => p.messageId === turn.messageId))
      await cancelGroupTurn(turn);
  } catch {
    await finish(chat.id, turn);
  }
}

export async function postMessage(id: string, text: string, files: GroupFiles = {}) {
  text = text.trim();
  if (!text && !files.attachments?.length) return false;
  return !!(await schedule(id, (chat) => append(chat, text, files)));
}

async function finish(id: string, turn: Delivery, result?: GroupResult) {
  const saved = await schedule(id, (current) => {
    const pending = current.pending.filter((p) => p.messageId !== turn.messageId);
    if (pending.length === current.pending.length) return;
    const chat = { ...current, pending };
    if (result?.status !== "done") {
      const retry = result?.status === "failed" ? { ...turn, messageId: newMessageId() } : turn;
      return { ...chat, failed: [...(chat.failed ?? []), retry] };
    }
    const key = threadKey(turn);
    const m = chat.roster.get(key);
    if (m && (m.through ?? 0) <= turn.through)
      chat.roster = new Map(chat.roster).set(key, {
        ...m,
        // Only advance past the participant's own answer if no other messages arrived in between.
        through: turn.through === current.messages.length ? turn.through + 1 : turn.through,
        lastRunId: result.runId,
        providerThreadId: result.providerThreadId ?? undefined,
      });
    return append(chat, result.text, {}, turn, result);
  });
  if (saved && result?.status !== "done") void reportFailure();
}

export async function retryDelivery(id: string, messageId: MessageId, dismiss = false) {
  await schedule(id, (chat) => {
    const turn = chat.failed?.find((t) => t.messageId === messageId);
    if (!turn) return;
    const failed = chat.failed?.filter((t) => t !== turn) ?? [];
    if (dismiss) return { ...chat, failed };
    if (!activeMember(chat, turn) || !canOperate(turn)) return;
    return { ...chat, failed, pending: [...chat.pending, { ...turn, queued: true }] };
  });
}

const watchDelivery = Atom.family(({ id, turn }: { id: string; turn: Delivery }) =>
  Atom.make((get) => {
    if (!get(liveShellEnvironmentIdsAtom).has(turn.environmentId)) return Effect.void;
    const shell = get(environmentThreadShells.quietThreadShellAtom(turn));
    if (threadRuntimeIsActive(shell?.runtime)) return Effect.void;

    // Only retry reads. The transaction that claimed the request owns dispatch.
    const read = (confirm = false) =>
      Effect.promise(() => readGroupTurn(turn, confirm).catch(() => undefined));
    return Effect.gen(function* () {
      let result = yield* read();
      if (!result || result.status === "pending") {
        // The window can close between committing the transcript and dispatching the turn.
        yield* Effect.sleep("30 seconds");
        result = yield* read(true);
      }
      if (result?.status !== "pending")
        yield* Effect.promise(() => finish(id, turn, result).catch(reportFailure));
    });
  }).pipe(Atom.setIdleTTL(0)),
);

const removedThreads = Atom.family((host: EnvironmentId) =>
  Atom.map(environmentShell.stateValueAtom(host), (state) => state.removedAt),
);
const groupedThreads = Atom.map(environmentThreadShells.quietThreadShellsAtom, (rows) =>
  threadGroups(rows.filter((t) => t.group && !t.archivedAt)),
);

function observeMembership(get: Atom.AtomContext, chat: ChatEntry) {
  const live = get(liveShellEnvironmentIdsAtom);
  const sequences = new Map<EnvironmentId, number>();
  const current = (host: EnvironmentId) => {
    if (sequences.has(host)) return true;
    if (!live.has(host) || !get(serverEnvironment.threadGroupsEnabledAtom(host))) return false;
    const state = environmentShell.stateValueAtom(host);
    const sequence = shellSnapshotSequence(get.once(state));
    if (sequence === undefined || sequence < (chat.membership?.get(host) ?? 0)) {
      get(state);
      return false;
    }
    sequences.set(host, sequence);
    return true;
  };
  const rows = get(groupedThreads).get(chat.id) ?? [];
  const joined = rows.filter((t) => current(t.environmentId) && !activeMember(chat, memberRef(t)));
  const members = activeMembers(chat);
  const left = members.filter((m) => {
    if (!current(m.environmentId)) return false;
    const row = get(environmentThreadShells.quietThreadShellAtom(memberRef(m)));
    // The shell leaves older settled threads out. Absence alone never revokes membership.
    return row
      ? row.group?.id !== chat.id || row.archivedAt !== null
      : get(removedThreads(m.environmentId)).has(m.id);
  });
  const title = rows[0]?.group?.name;
  const name =
    title &&
    title !== chat.name &&
    members.every((m) => sequences.has(m.environmentId)) &&
    rows.every((t) => sequences.has(t.environmentId) && t.group?.name === title)
      ? title
      : undefined;
  if (joined.length || left.length || name)
    void reconcileParticipants(chat.id, { sequences, joined, left, name }).catch(reportFailure);
}

export function startGroupChats(registry: AtomRegistry.AtomRegistry) {
  const active = Atom.make((get) => {
    const read = () => useChats.getState().filter((c) => !c.ended);
    get.addFinalizer(useChats.subscribe(() => get.setSelf(read())));
    return read();
  });
  void loadChats().catch(reportFailure);
  return registry.mount(
    Atom.make((get) => {
      for (const chat of get(active)) {
        observeMembership(get, chat);
        for (const turn of chat.pending)
          if (!turn.queued) get.mount(watchDelivery({ id: chat.id, turn }));
      }
    }),
  );
}

export function pendingFor(chat: ChatEntry, { environmentId, threadId }: ScopedThreadRef) {
  return chat.pending.find((p) => p.environmentId === environmentId && p.threadId === threadId);
}

export function hasGroupTurn(ref: ScopedThreadRef) {
  return useChats.getState().some((chat) => pendingFor(chat, ref));
}
