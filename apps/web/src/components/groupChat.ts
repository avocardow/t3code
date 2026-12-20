import { markdownLinkExclusionRanges } from "@t3tools/shared/composerContextReferences";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope, MessageId } from "@t3tools/contracts";
import type { ChatAttachment, ScopedThreadRef, ThreadGroup, ThreadId } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { editChat, loadChats, useChats } from "./groupChatStorage";
export { useChats } from "./groupChatStorage";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "../state/environments";
import { readThreadShell } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { environmentThreadShells } from "../state/threads";
import { cancelGroupTurn, readGroupTurn, sendGroupTurn } from "./groupChatTransport";
import { deleteGroupFiles } from "./groupChatFiles";
import { toastManager } from "./ui/toast";

export type Member = {
  environmentId: ScopedThreadRef["environmentId"];
  id: ThreadId;
  handle: string;
  accent?: number;
  received?: boolean;
  leftAt?: number;
  through?: number;
  providerThreadId?: string | undefined;
  lastRunId?: string;
};
type Delivery = ScopedThreadRef & {
  messageId: MessageId;
  name: string;
  createdAt?: string;
  position?: number;
  attachments?: readonly ChatAttachment[] | undefined;
  from?: number | undefined;
  queued?: boolean;
  remaining: number;
  through: number;
};
export type Chat = {
  id: string;
  name: string;
  environmentId: ScopedThreadRef["environmentId"];
  ended: boolean;
  members: Member[];
  messages: {
    id?: MessageId;
    position?: number;
    author: string;
    providerThreadId?: string;
    text: string;
    createdAt?: string;
    tokens?: number;
    model?: string;
    attachments?: readonly ChatAttachment[];
  }[];
  pending: Delivery[];
  failed?: Delivery[];
  muted?: boolean;
  read?: number;
  former?: Member[];
  replyLimit?: number;
  nextPosition?: number;
};

export const groupChatRoute = (chatId: string) => ({
  to: "/group-chat/$chatId" as const,
  params: { chatId },
});
export function activeChat(id: string) {
  return useChats.getState().find((chat) => chat.id === id && !chat.ended);
}

export function renameChat(group: ThreadGroup) {
  if (activeChat(group.id))
    void updateChat(group.id, (chat) => ({ ...chat, name: group.name })).catch(reportFailure);
}

export function updateChat(id: string, change: (chat: Chat) => Chat | undefined) {
  return editChat(id, (chat) => (chat ? change(chat) : undefined));
}

export function orderedMessages(chat: Chat, includePending = false) {
  const messages = chat.messages.map((m, i) => ({
    ...m,
    id: m.id ?? MessageId.make(chat.id + "-" + (m.position ?? i)),
    position: m.position ?? i,
    live: false,
  }));
  if (includePending)
    for (const turn of chat.pending)
      messages.push({
        id: turn.messageId,
        author: turn.name,
        text: "",
        position: turn.position ?? messages.length,
        live: true,
        ...(turn.createdAt && { createdAt: turn.createdAt }),
      });
  return messages.sort((a, b) => a.position - b.position);
}

export function exportChat(chat: Chat) {
  const ordered = orderedMessages(chat);
  return [
    "# " + chat.name,
    ...ordered.map((m) =>
      [
        "## " + (m.author || "Human"),
        m.createdAt,
        m.text,
        ...(m.attachments?.map((a) => a.name) ?? []),
      ]
        .filter(Boolean)
        .join("\n\n"),
    ),
  ].join("\n\n");
}

export async function clearGroupChatsEnvironment(environmentId: Chat["environmentId"]) {
  await loadChats();
  for (const chat of useChats.getState()) {
    if (![...chat.members, ...(chat.former ?? [])].some((m) => m.environmentId === environmentId))
      continue;
    await editChat(chat.id, () => null);
    deleteGroupFiles([
      "draft/" + chat.id,
      ...chat.messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? []),
    ]);
  }
}

type Participant = Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">;
function participants(threads: readonly Participant[], existing: Member[] = []) {
  const handles = new Set<string>(["Human", "everyone", ...existing.map((m) => m.handle)]);
  return threads.map(({ environmentId, id, title }, index) => {
    const name = title.trim().replace(/\s+/gu, " ") || id;
    let handle = name;
    for (let n = 2; handles.has(handle); n++) handle = name + " (" + n + ")";
    handles.add(handle);
    return { environmentId, id, handle, accent: existing.length + index };
  });
}

export async function changeParticipants(
  id: string,
  threads: readonly Participant[],
  remove: boolean,
) {
  await updateChat(id, (chat) => {
    if (chat.ended) return;
    const former = chat.former ?? [];
    const matches = (m: Member, t: Participant) =>
      m.id === t.id && m.environmentId === t.environmentId;
    if (!remove) {
      const incoming = threads.filter((t) => !chat.members.some((m) => matches(m, t)));
      if (!incoming.length) return;
      const returning = former.filter((m) => incoming.some((t) => matches(m, t)));
      const added = participants(
        incoming.filter((t) => !returning.some((m) => matches(m, t))),
        [...chat.members, ...former],
      );
      const members = [
        ...chat.members,
        ...returning.map(({ id, environmentId, handle, accent }) => ({
          id,
          environmentId,
          handle,
          ...(accent !== undefined && { accent }),
        })),
        ...added,
      ];
      return { ...chat, members, former: former.filter((m) => !returning.includes(m)) };
    }
    const leaving = chat.members.filter((m) => threads.some((t) => matches(m, t)));
    const members = chat.members.filter((m) => !leaving.includes(m));
    const keep = (t: Delivery) => !leaving.some((m) => isMember(m, t));
    return {
      ...chat,
      members,
      former: [...former, ...leaving.map((m) => ({ ...m, leftAt: chat.messages.length }))],
      pending: chat.pending.filter(keep),
      failed: chat.failed?.filter(keep) ?? [],
    };
  });
}

export function registerChat(group: ThreadGroup, threads: readonly Participant[]) {
  const members = participants(threads);
  return editChat(group.id, (current) =>
    current
      ? undefined
      : {
          id: group.id,
          name: group.name,
          environmentId: threads[0]!.environmentId,
          members,
          ended: false,
          messages: [],
          pending: [],
        },
  );
}

function unseenMessages(
  chat: Chat,
  member: Member,
  through = chat.messages.length,
  from = member.through ?? 0,
) {
  const session = readThreadShell({
    environmentId: member.environmentId,
    threadId: member.id,
  })?.activeProviderThreadId;
  if (!session || session !== member.providerThreadId) return chat.messages.slice(0, through);
  return chat.messages
    .slice(from, through)
    .filter((m) => m.author !== member.handle || m.providerThreadId !== session);
}

function transcript(messages: Chat["messages"]) {
  return messages
    .map(
      ({ author, text, attachments }) =>
        (author || "Human") +
        ": " +
        [text, ...(attachments ?? []).map((a) => "[" + a.name + "]")].filter(Boolean).join(" "),
    )
    .join("\n\n");
}

function isMember(m: Member, ref: ScopedThreadRef) {
  return m.environmentId === ref.environmentId && m.id === ref.threadId;
}

export async function groupHistory(ref: ScopedThreadRef) {
  await loadChats().catch(reportFailure);
  return useChats.getState().flatMap((chat) => {
    const member = (chat.ended ? chat.members : [])
      .concat(chat.former ?? [])
      .find((m) => isMember(m, ref) && !m.received);
    if (!member) return [];
    const messages = unseenMessages(chat, member, member.leftAt);
    return messages.length ? [{ ...chat, messages }] : [];
  });
}

export function withGroupHistory(history: Chat[], text: string) {
  if (!history.length) return text;
  return (
    history
      .map(
        (chat) =>
          "Archived group chat (reference only): " + chat.name + "\n" + transcript(chat.messages),
      )
      .join("\n\n") +
    "\n\nCurrent request:\n" +
    text
  );
}

export async function acknowledgeHistory(history: Chat[], ref: ScopedThreadRef) {
  for (const record of history) {
    await updateChat(record.id, (chat) => ({
      ...chat,
      former: (chat.former ?? []).map((m) => (isMember(m, ref) ? { ...m, received: true } : m)),
      members: chat.members.map((member) =>
        isMember(member, ref) ? { ...member, received: true } : member,
      ),
    })).catch(reportFailure);
  }
}

export function endChat(id: string) {
  return stopChat(id, { ended: true }).then((saved) => {
    if (saved) deleteGroupFiles(["draft/" + id]);
    return saved;
  });
}

export async function stopChat(
  id: string,
  { ended = false, messageId }: { ended?: boolean; messageId?: MessageId } = {},
) {
  let targets: Delivery[] = [];
  const saved = await schedule(id, (chat) => {
    if (chat.ended) return;
    targets = chat.pending.filter((p) => !messageId || p.messageId === messageId);
    if (!ended && !targets.length) return;
    return { ...chat, ended, pending: chat.pending.filter((p) => !targets.includes(p)) };
  }).catch(reportFailure);
  if (saved)
    await Promise.all(
      targets
        .filter((t) => !t.queued)
        .map((turn) => cancelGroupTurn(turn, turn.messageId).catch(reportFailure)),
    );
  return !!saved;
}

async function reportFailure() {
  const m = await getMessages();
  toastManager.add({ type: "error", title: m(msg("Group chat request failed")) });
}

export function groupMentions(members: readonly Member[], text: string) {
  const ranges: { member: Member; start: number; end: number }[] = [];
  if (!text.includes("@")) return ranges;
  const excluded = markdownLinkExclusionRanges(text);
  const sorted = [...members].sort((a, b) => b.handle.length - a.handle.length);
  let end = 0;
  for (const match of text.matchAll(/(?<!\S)@/gu)) {
    if (
      match.index < end ||
      excluded.some((r) => match.index >= r.start && match.index < r.end) ||
      /^\s*>/u.test(text.slice(text.lastIndexOf("\n", match.index) + 1, match.index))
    )
      continue;
    const tail = text.slice(match.index + 1);
    const target = sorted.find(
      (m) => tail.startsWith(m.handle) && /^(?:$|[\s.,!?:;])/u.test(tail.slice(m.handle.length)),
    );
    if (target) {
      end = match.index + 1 + target.handle.length;
      ranges.push({ member: target, start: match.index, end });
    }
  }
  return ranges;
}
export function mentionedMembers(members: readonly Member[], text: string) {
  return [...new Set(groupMentions(members, text).map((r) => r.member))];
}

export function expandEveryone(members: Member[], text: string) {
  if (!text.includes("@everyone") || members.some((m) => m.handle === "everyone")) return text;
  const all = { ...members[0]!, handle: "everyone" };
  const mentions = groupMentions([...members, all], text);
  for (const r of mentions.reverse())
    if (r.member === all)
      text =
        text.slice(0, r.start) + members.map((m) => "@" + m.handle).join(" ") + text.slice(r.end);
  return text;
}

type GroupFiles = {
  attachments?: readonly ChatAttachment[];
  uploads?: ReadonlyMap<ScopedThreadRef["environmentId"], readonly ChatAttachment[]>;
};

function append(
  chat: Chat,
  text: string,
  {
    sender,
    providerThreadId,
    tokens,
    model,
    uploads,
    attachments = [],
  }: GroupFiles & {
    sender?: Delivery;
    providerThreadId?: string | null | undefined;
    tokens?: number | undefined;
    model?: string | undefined;
  },
) {
  const targets = mentionedMembers(chat.members, text).filter(
    (m) => !sender || !isMember(m, sender),
  );
  if (
    !sender &&
    !chat.members.some((m) => readEnvironmentScope(m.environmentId, AuthOrchestrationOperateScope))
  ) {
    void reportFailure();
    return;
  }
  const author = sender?.name ?? "";
  // Keep delivery order for context cursors, but reserve each bubble's place before replies arrive.
  const position =
    chat.nextPosition ??
    [...chat.messages, ...chat.pending, ...(chat.failed ?? [])].reduce(
      (next, item, index) => Math.max(next, (item.position ?? index) + 1),
      0,
    );
  const firstSlot = sender?.position === undefined ? position + 1 : position;
  const createdAt = new Date().toISOString();
  const messages = [
    ...chat.messages,
    {
      author,
      text,
      ...(model && { model }),
      ...(providerThreadId && { providerThreadId }),
      ...(tokens !== undefined && { tokens }),
      ...(attachments.length && { attachments }),
      id: sender?.messageId ?? newMessageId(),
      position: sender?.position ?? position,
      createdAt,
    },
  ];

  // Split one allowance across all reply branches so a conversation cannot grow exponentially.
  const budget = sender?.remaining ?? targets.length + (chat.replyLimit ?? 8);
  const recipients = targets.slice(0, budget);
  const turns = recipients.map((m, index) => ({
    environmentId: m.environmentId,
    threadId: m.id,
    name: m.handle,
    createdAt,
    position: firstSlot + index,
    messageId: newMessageId(),
    through: messages.length,
    queued: true,
    attachments: uploads?.get(m.environmentId),
    remaining: Math.floor((budget - index - 1) / recipients.length),
  }));
  return {
    ...chat,
    messages,
    pending: [...chat.pending, ...turns],
    nextPosition: firstSlot + turns.length,
  };
}

// Claim only the first waiting request per participant inside the cross-window transaction.
// Its prompt can now start after the previous successful request, even for rapid mentions.
async function schedule(id: string, change: (chat: Chat) => Chat | undefined) {
  const claimed: Delivery[] = [];
  const saved = await updateChat(id, (current) => {
    const chat = change(current);
    if (!chat) return;
    const busy = new Set(chat.pending.filter((t) => !t.queued).map((t) => t.name));
    const pending = chat.pending.map((turn) => {
      if (!turn.queued || busy.has(turn.name)) return turn;
      busy.add(turn.name);
      const member = chat.members.find((m) => isMember(m, turn));
      const from = member && (member.through ?? 0) < turn.through ? member.through : turn.from;
      const active = { ...turn, queued: false, from };
      claimed.push(active);
      return active;
    });
    return { ...chat, pending };
  });
  if (saved && claimed.length) void deliver(saved, claimed).catch(reportFailure);
  return saved;
}

async function deliver(chat: Chat, turns: Delivery[]) {
  await Promise.all(
    turns.map(async (turn) => {
      const member = chat.members.find((m) => isMember(m, turn));
      if (
        !member ||
        !readEnvironmentScope(turn.environmentId, AuthOrchestrationOperateScope) ||
        readThreadShell(turn)?.group?.id !== chat.id
      ) {
        await finish(chat.id, turn);
        return;
      }
      const prompt = [
        "Group chat: " + chat.name + ". You are @" + turn.name + ".",
        "Only your final reply is shared. Keep private messages private. To invite a reply, mention a participant by exact name: " +
          chat.members
            .filter((m) => !isMember(m, turn))
            .map((m) => "@" + m.handle)
            .join(", ") +
          ". Otherwise omit mentions. Do not send messages through tools.",
        transcript(unseenMessages(chat, member, turn.through, turn.from ?? 0)),
      ].join("\n\n");
      try {
        await sendGroupTurn(turn, prompt, turn.messageId, turn.attachments);
        if (!activeChat(chat.id)?.pending.some((p) => p.messageId === turn.messageId))
          await cancelGroupTurn(turn, turn.messageId);
      } catch {
        await finish(chat.id, turn);
      }
    }),
  );
}

export async function postMessage(id: string, text: string, files: GroupFiles = {}) {
  const next = await schedule(id, (chat) => {
    if (chat.ended || !(text.trim() || files.attachments?.length)) return;
    return append(chat, expandEveryone(chat.members, text.trim()), files);
  });
  return !!next;
}

async function finish(
  id: string,
  turn: Delivery,
  result?: Awaited<ReturnType<typeof readGroupTurn>>,
) {
  const saved = await schedule(id, (current) => {
    if (!current.pending.some((p) => p.messageId === turn.messageId)) return;
    const chat = {
      ...current,
      pending: current.pending.filter((p) => p.messageId !== turn.messageId),
    };
    if (result?.status !== "done")
      return {
        ...chat,
        failed: [
          ...(chat.failed ?? []),
          result?.status === "failed" ? { ...turn, messageId: newMessageId() } : turn,
        ],
      };
    chat.members = chat.members.map((m) =>
      isMember(m, turn) && (m.through ?? 0) <= turn.through
        ? {
            ...m,
            through: turn.through,
            lastRunId: result.runId,
            providerThreadId: result.providerThreadId ?? undefined,
          }
        : m,
    );
    return append(chat, result.text, {
      sender: turn,
      providerThreadId: result.providerThreadId,
      model: result.model,
      tokens: result.tokens,
    });
  });
  if (saved && result?.status !== "done") void reportFailure();
}

export async function retryDelivery(id: string, messageId: MessageId, dismiss = false) {
  await schedule(id, (chat) => {
    const turn = chat.failed?.find((t) => t.messageId === messageId);
    if (!turn || chat.ended) return;
    const failed = chat.failed?.filter((t) => t !== turn) ?? [];
    if (dismiss) return { ...chat, failed };
    if (
      !chat.members.some((m) => isMember(m, turn)) ||
      !readEnvironmentScope(turn.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    return { ...chat, failed, pending: [...chat.pending, { ...turn, queued: true }] };
  });
}

export function useGroupChatRouting() {
  const connected = useConnectedEnvironmentIds();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to pending turns while the client is open.
  useEffect(() => {
    const watching = new Map<MessageId, () => void>();
    function sync() {
      const pending = new Set<MessageId>();
      for (const { id, pending: turns } of useChats.getState())
        for (const turn of turns) {
          if (turn.queued || !connected.includes(turn.environmentId)) continue;
          pending.add(turn.messageId);
          if (watching.has(turn.messageId)) continue;
          let timer: number | undefined;
          const check = async (confirmMissing = false) => {
            const thread = readThreadShell(turn);
            if (!thread || threadRuntimeIsActive(thread.runtime)) return;
            const result = await readGroupTurn(turn, turn.messageId, confirmMissing);
            if (!watching.has(turn.messageId)) return;
            if (result.status === "pending") {
              // A window can close between committing the transcript and dispatching the turn.
              if (!confirmMissing && timer === undefined)
                timer = window.setTimeout(() => {
                  void check(true).catch(reportFailure);
                }, 30_000);
              return;
            }
            await finish(id, turn, result);
          };
          const unsubscribe = appAtomRegistry.subscribe(
            environmentThreadShells.threadShellAtom(turn),
            () => {
              void check().catch(reportFailure);
            },
            { immediate: true },
          );
          watching.set(turn.messageId, () => {
            window.clearTimeout(timer);
            unsubscribe();
          });
        }
      for (const [id, stop] of watching)
        if (!pending.has(id)) {
          stop();
          watching.delete(id);
        }
    }
    void loadChats().catch(reportFailure);
    const stop = useChats.subscribe(sync);
    sync();
    return () => {
      stop();
      for (const unsub of watching.values()) unsub();
      watching.clear();
    };
  }, [connected]);
}

export function hasGroupTurn(ref: ScopedThreadRef) {
  return useChats
    .getState()
    .some((chat) =>
      chat.pending.some(
        (p) => p.environmentId === ref.environmentId && p.threadId === ref.threadId,
      ),
    );
}
