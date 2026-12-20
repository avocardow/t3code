import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { MessageId, ScopedThreadRef, ThreadGroup, ThreadId } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import { create } from "zustand";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { environmentThreadShells } from "../state/threads";
import { cancelGroupTurn, readGroupTurn, sendGroupTurn } from "./groupChatTransport";
import { toastManager } from "./ui/toast";

type Member = { id: ThreadId; name: string; handle: string; received?: boolean };
type Delivery = ScopedThreadRef & { messageId: MessageId; name: string; depth: number };
type Chat = {
  id: string;
  name: string;
  environmentId: ScopedThreadRef["environmentId"];
  ended: boolean;
  members: Member[];
  messages: { author: string; text: string }[];
  pending: Delivery[];
};

const key = "t3.groupChats.v1";
function load(): Chat[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "[]");
  } catch {
    return [];
  }
}
export const useChats = create<Chat[]>(load);
const useSelection = create<{ id?: string }>(() => ({}));
export const openChat = (id: string) => useSelection.setState({ id });
export const closeChat = () => useSelection.setState({}, true);
export function useOpenChat() {
  const id = useSelection((s) => s.id);
  return useChats((chats) => chats.find((chat) => chat.id === id));
}
export function useIsChat(id: string) {
  return useChats((chats) => chats.some((chat) => chat.id === id && !chat.ended));
}

export function clearGroupChatsEnvironment(environmentId: Chat["environmentId"]) {
  const chats = load();
  const remaining = chats.filter((chat) => chat.environmentId !== environmentId);
  if (remaining.length === chats.length) return;
  if (remaining.length) localStorage.setItem(key, JSON.stringify(remaining));
  else localStorage.removeItem(key);
  useChats.setState(remaining, true);
}

function save(chat: Chat) {
  const chats = [chat, ...load().filter((item) => item.id !== chat.id)];
  localStorage.setItem(key, JSON.stringify(chats));
  useChats.setState(chats, true);
}

export function registerChat(group: ThreadGroup, threads: readonly EnvironmentThreadShell[]) {
  const handles = new Set<string>(["Human"]);
  const members = threads.map(({ id, title }) => {
    const name = title.trim().replace(/\s+/gu, " ") || id;
    let handle = name;
    for (let n = 2; handles.has(handle); n++) handle = name + " (" + n + ")";
    handles.add(handle);
    return { id, name, handle };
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
  openChat(group.id);
}

function transcript(chat: Chat) {
  return chat.messages.map(({ author, text }) => (author || "Human") + ": " + text).join("\n\n");
}

export function groupHistory(ref: ScopedThreadRef) {
  return useChats
    .getState()
    .filter(
      (chat) =>
        chat.ended &&
        chat.environmentId === ref.environmentId &&
        chat.members.some((m) => m.id === ref.threadId && !m.received) &&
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

export function acknowledgeHistory(history: Chat[], id: ThreadId) {
  for (const record of history) {
    const chat = load().find((item) => item.id === record.id);
    if (chat)
      save({
        ...chat,
        members: chat.members.map((member) =>
          member.id === id ? { ...member, received: true } : member,
        ),
      });
  }
}

export function endChat(id: string) {
  const chat = load().find((item) => item.id === id);
  if (!chat || chat.ended) return;
  save({ ...chat, ended: true, pending: [] });
  for (const turn of chat.pending) void cancelGroupTurn(turn, turn.messageId).catch(reportFailure);
  openChat(id);
}

async function reportFailure() {
  const m = await getMessages();
  toastManager.add({ type: "error", title: m(msg("Group chat request failed")) });
}

function append(chat: Chat, text: string, sender?: Delivery) {
  const canOperate = readEnvironmentScope(chat.environmentId, AuthOrchestrationOperateScope);
  if (!canOperate && !sender) return;
  const depth = (sender?.depth ?? 0) + 1;
  const author = sender?.name ?? "";
  const messages = [...chat.messages, { author, text }];
  const recipients = new Set<Member>();
  const sorted = [...chat.members].sort((a, b) => b.handle.length - a.handle.length);
  for (const match of text.matchAll(/(?<!\S)@/gu)) {
    const tail = text.slice(match.index + 1);
    const target = sorted.find(
      (m) => tail.startsWith(m.handle) && /^(?:$|[\s.,!?:;])/u.test(tail.slice(m.handle.length)),
    );
    if (canOperate && target && target.id !== sender?.threadId && depth <= 8)
      recipients.add(target);
  }
  const turns = Array.from(recipients, (m) => ({
    environmentId: chat.environmentId,
    threadId: m.id,
    name: m.handle,
    messageId: newMessageId(),
    depth,
  }));
  const next = { ...chat, messages, pending: [...chat.pending, ...turns] };
  save(next);
  for (const turn of turns) {
    if (readThreadShell(turn)?.group?.id !== chat.id) {
      finish(chat.id, turn, "");
      continue;
    }
    const prompt = [
      "Group chat: " + chat.name + ". You are @" + turn.name + ".",
      "Only your final reply is shared. Keep private messages private. To invite a reply, mention a participant by exact name: " +
        chat.members.map((m) => "@" + m.handle).join(", ") +
        ". Otherwise omit mentions. Do not send messages through tools.",
      transcript(next),
    ].join("\n\n");
    void sendGroupTurn(turn, prompt, turn.messageId)
      .then(() => {
        if (useChats.getState().find((c) => c.id === chat.id)?.ended)
          return cancelGroupTurn(turn, turn.messageId);
      })
      .catch(() => finish(chat.id, turn, ""));
  }
}

export function postMessage(text: string) {
  const chat = load().find((item) => item.id === useSelection.getState().id);
  if (chat && !chat.ended && text.trim()) append(chat, text.trim());
}

function finish(id: string, turn: Delivery, text: string) {
  const chat = load().find((item) => item.id === id);
  if (!chat?.pending.some((p) => p.messageId === turn.messageId)) return;
  chat.pending = chat.pending.filter((p) => p.messageId !== turn.messageId);
  if (text) append(chat, text, turn);
  else {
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
              finish(chat.id, turn, result.status === "done" ? result.text : "");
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
    .some(
      (chat) =>
        chat.environmentId === ref.environmentId &&
        chat.pending.some((p) => p.threadId === ref.threadId),
    );
}
