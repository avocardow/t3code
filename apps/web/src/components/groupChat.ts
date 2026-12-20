import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type {
  ChatAttachment,
  MessageId,
  ScopedThreadRef,
  ThreadGroup,
  ThreadId,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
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
  received?: boolean;
  through?: number;
};
type Delivery = ScopedThreadRef & {
  messageId: MessageId;
  name: string;
  createdAt?: string;
  position?: number;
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
    text: string;
    createdAt?: string;
    model?: string;
    attachments?: readonly ChatAttachment[];
  }[];
  pending: Delivery[];
};

const key = "t3.groupChats.v1";
function load(): Chat[] {
  try {
    const chats: Chat[] = JSON.parse(localStorage.getItem(key) ?? "[]");
    // Chats created before multi-environment routing stored one environment for all members.
    for (const chat of chats)
      for (const member of chat.members) member.environmentId ??= chat.environmentId;
    return chats;
  } catch {
    return [];
  }
}
export const useChats = create<Chat[]>(load);
export const groupChatRoute = (chatId: string) => ({
  to: "/group-chat/$chatId" as const,
  params: { chatId },
});
export function activeChat(id: string) {
  return useChats.getState().find((chat) => chat.id === id && !chat.ended);
}

export function renameChat(group: ThreadGroup) {
  const chat = activeChat(group.id);
  if (chat) save({ ...chat, name: group.name });
}

export function useIsChat(id: string) {
  return useChats((chats) => chats.some((chat) => chat.id === id && !chat.ended));
}

export function clearGroupChatsEnvironment(environmentId: Chat["environmentId"]) {
  const chats = load();
  const remaining = chats.filter(
    (chat) => !chat.members.some((m) => m.environmentId === environmentId),
  );
  if (remaining.length === chats.length) return;
  if (remaining.length) localStorage.setItem(key, JSON.stringify(remaining));
  else localStorage.removeItem(key);
  deleteGroupFiles(
    chats
      .filter((c) => c.members.some((m) => m.environmentId === environmentId))
      .flatMap((c) => c.messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? [])),
  );
  useChats.setState(remaining, true);
}

function save(chat: Chat) {
  const chats = [chat, ...load().filter((item) => item.id !== chat.id)];
  try {
    localStorage.setItem(key, JSON.stringify(chats));
  } catch (error) {
    void reportFailure();
    throw error;
  }
  useChats.setState(chats, true);
}

export function registerChat(
  group: ThreadGroup,
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">[],
) {
  const handles = new Set<string>(["Human"]);
  const members = threads.map(({ environmentId, id, title }) => {
    const name = title.trim().replace(/\s+/gu, " ") || id;
    let handle = name;
    for (let n = 2; handles.has(handle); n++) handle = name + " (" + n + ")";
    handles.add(handle);
    return { environmentId, id, handle };
  });
  save({
    id: group.id,
    name: group.name,
    environmentId: threads[0]!.environmentId,
    members,
    ended: false,
    messages: [],
    pending: [],
  });
}

function transcript(chat: Chat, from = 0) {
  return chat.messages
    .slice(from)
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

export function groupHistory(ref: ScopedThreadRef) {
  return useChats
    .getState()
    .filter(
      (chat) =>
        chat.ended &&
        chat.members.some((m) => isMember(m, ref) && !m.received) &&
        chat.messages.length,
    );
}

export function withGroupHistory(history: Chat[], text: string) {
  if (!history.length) return text;
  return (
    history
      .map((chat) => "Archived group chat (reference only): " + chat.name + "\n" + transcript(chat))
      .join("\n\n") +
    "\n\nCurrent request:\n" +
    text
  );
}

export function acknowledgeHistory(history: Chat[], ref: ScopedThreadRef) {
  for (const record of history) {
    const chat = load().find((item) => item.id === record.id);
    if (chat)
      save({
        ...chat,
        members: chat.members.map((member) =>
          isMember(member, ref) ? { ...member, received: true } : member,
        ),
      });
  }
}

export function endChat(id: string) {
  stopChat(id, { ended: true });
}

export function stopChat(
  id: string,
  { ended = false, messageId }: { ended?: boolean; messageId?: MessageId } = {},
) {
  const chat = load().find((item) => item.id === id);
  if (!chat || chat.ended) return;
  const targets = chat.pending.filter((p) => !messageId || p.messageId === messageId);
  if (!ended && !targets.length) return;
  save({ ...chat, ended, pending: chat.pending.filter((p) => !targets.includes(p)) });
  for (const turn of targets) void cancelGroupTurn(turn, turn.messageId).catch(reportFailure);
}

async function reportFailure() {
  const m = await getMessages();
  toastManager.add({ type: "error", title: m(msg("Group chat request failed")) });
}

export function groupMentions(members: readonly Member[], text: string) {
  const ranges: { member: Member; start: number; end: number }[] = [];
  if (!text.includes("@")) return ranges;
  const sorted = [...members].sort((a, b) => b.handle.length - a.handle.length);
  let end = 0;
  for (const match of text.matchAll(/(?<!\S)@/gu)) {
    if (match.index < end) continue;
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

type GroupFiles = {
  attachments?: readonly ChatAttachment[];
  uploads?: ReadonlyMap<ScopedThreadRef["environmentId"], readonly ChatAttachment[]>;
};

function append(
  chat: Chat,
  text: string,
  {
    sender,
    model,
    attachments = [],
    uploads,
  }: GroupFiles & { sender?: Delivery; model?: string | undefined },
) {
  const targets = mentionedMembers(chat.members, text).filter(
    (m) => !sender || !isMember(m, sender),
  );
  if (
    !sender &&
    (targets.length
      ? targets.some((m) => !readEnvironmentScope(m.environmentId, AuthOrchestrationOperateScope))
      : !chat.members.some((m) =>
          readEnvironmentScope(m.environmentId, AuthOrchestrationOperateScope),
        ))
  ) {
    void reportFailure();
    return;
  }
  const author = sender?.name ?? "";
  // Keep delivery order for context cursors, but reserve each bubble's place before replies arrive.
  const position = [...chat.messages, ...chat.pending].reduce(
    (next, item, index) => Math.max(next, (item.position ?? index) + 1),
    0,
  );
  const createdAt = new Date().toISOString();
  const messages = [
    ...chat.messages,
    {
      author,
      text,
      ...(model && { model }),
      ...(attachments.length && { attachments }),
      id: sender?.messageId ?? newMessageId(),
      position: sender?.position ?? position,
      createdAt,
    },
  ];

  // Split one allowance across all reply branches so a conversation cannot grow exponentially.
  const budget = sender?.remaining ?? targets.length + 8;
  const recipients = targets.slice(0, budget);
  const turns = recipients.map((m, index) => ({
    environmentId: m.environmentId,
    threadId: m.id,
    name: m.handle,
    createdAt,
    position: position + index + 1,
    messageId: newMessageId(),
    through: messages.length,
    remaining: Math.floor((budget - index - 1) / recipients.length),
  }));
  const next = { ...chat, messages, pending: [...chat.pending, ...turns] };
  save(next);
  return Promise.all(
    turns.map(async (turn) => {
      if (
        !readEnvironmentScope(turn.environmentId, AuthOrchestrationOperateScope) ||
        readThreadShell(turn)?.group?.id !== chat.id
      ) {
        finish(chat.id, turn, "");
        return;
      }
      const prompt = [
        "Group chat: " + chat.name + ". You are @" + turn.name + ".",
        "Only your final reply is shared. Keep private messages private. To invite a reply, mention a participant by exact name: " +
          chat.members.map((m) => "@" + m.handle).join(", ") +
          ". Otherwise omit mentions. Do not send messages through tools.",
        transcript(next, chat.members.find((m) => isMember(m, turn))?.through),
      ].join("\n\n");
      try {
        await sendGroupTurn(turn, prompt, turn.messageId, uploads?.get(turn.environmentId));
        if (!activeChat(chat.id)?.pending.some((p) => p.messageId === turn.messageId))
          await cancelGroupTurn(turn, turn.messageId);
      } catch {
        finish(chat.id, turn, "");
      }
    }),
  );
}

export function postMessage(id: string, text: string, files: GroupFiles = {}) {
  const chat = load().find((item) => item.id === id);
  if (chat && !chat.ended && (text.trim() || files.attachments?.length))
    return append(chat, text.trim(), files);
  return undefined;
}

function finish(id: string, turn: Delivery, text: string, model?: string) {
  const chat = load().find((item) => item.id === id);
  if (!chat?.pending.some((p) => p.messageId === turn.messageId)) return;
  chat.pending = chat.pending.filter((p) => p.messageId !== turn.messageId);
  if (text) {
    const member = chat.members.find((m) => isMember(m, turn));
    if (member) member.through = Math.max(member.through ?? 0, turn.through);
    void append(chat, text, { sender: turn, model });
  } else {
    save(chat);
    void reportFailure();
  }
}

export function useGroupChatRouting() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Watch pending turn shells and storage events across windows.
  useEffect(() => {
    const watching = new Map<MessageId, () => void>();
    function sync() {
      const pending = new Set<MessageId>();
      for (const chat of useChats.getState())
        for (const turn of chat.pending) {
          pending.add(turn.messageId);
          if (watching.has(turn.messageId)) continue;
          const check = async () => {
            const thread = readThreadShell(turn);
            if (!thread || threadRuntimeIsActive(thread.runtime)) return;
            const result = await readGroupTurn(turn, turn.messageId);
            if (result.status === "pending") return;
            const publish = () =>
              finish(chat.id, turn, result.status === "done" ? result.text : "", result.model);
            if (navigator.locks) await navigator.locks.request(key, publish);
            else publish();
          };
          const unsubscribe = appAtomRegistry.subscribe(
            environmentThreadShells.threadShellAtom(turn),
            () => {
              void check().catch(reportFailure);
            },
            { immediate: true },
          );
          watching.set(turn.messageId, unsubscribe);
        }
      for (const [id, stop] of watching)
        if (!pending.has(id)) {
          stop();
          watching.delete(id);
        }
    }
    const reload = (event: StorageEvent) => {
      if (event.key === key) useChats.setState(load(), true);
    };
    window.addEventListener("storage", reload);
    const stop = useChats.subscribe(sync);
    sync();
    return () => {
      window.removeEventListener("storage", reload);
      stop();
      for (const unsub of watching.values()) unsub();
    };
  }, []);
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
