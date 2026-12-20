import { newMessageId } from "../lib/utils";
import { create } from "zustand";
import type { Chat } from "./groupChat";

const legacyKey = "t3.groupChats.v1";
export const useChats = create<Chat[]>(() => []);
let ready: Promise<void> | undefined;
let channel: BroadcastChannel | undefined;

export function groupStore(name: "chats" | "files") {
  const database = name === "chats" ? "t3code:group-chats" : "t3code:group-chat-files";
  return (mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) =>
    new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(database, 1);
      open.onupgradeneeded = () =>
        open.result.createObjectStore(name, name === "chats" ? { keyPath: "id" } : undefined);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        let tx: IDBTransaction | undefined;
        try {
          tx = db.transaction(name, mode);
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx?.error);
          run(tx.objectStore(name));
        } catch (error) {
          tx?.abort();
          reject(error);
        } finally {
          db.close();
        }
      };
    });
}

const transaction = groupStore("chats");

function publish(id: string, chat: Chat | null) {
  const others = useChats.getState().filter((c) => c.id !== id);
  useChats.setState(chat ? [chat, ...others] : others, true);
}

async function initialize() {
  if (typeof indexedDB === "undefined") return;
  const old = localStorage.getItem(legacyKey);
  if (old) {
    const chats: Chat[] = JSON.parse(old);
    await transaction("readwrite", (store) => {
      for (const chat of chats) {
        for (const [index, member] of chat.members.entries()) {
          member.environmentId ??= chat.environmentId;
          member.accent ??= index;
        }
        for (const message of chat.messages) message.id ??= newMessageId();
        chat.read ??= chat.messages.length;
        const existing = store.getKey(chat.id);
        existing.onsuccess = () => {
          if (existing.result === undefined) store.put(chat);
        };
      }
    });
    localStorage.removeItem(legacyKey);
  }
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel("t3code:group-chats");
    channel.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      void transaction("readonly", (store) => {
        const request = store.get(data);
        request.onsuccess = () => publish(data, request.result ?? null);
      });
    };
  }
  await transaction("readonly", (store) => {
    const request = store.getAll();
    request.onsuccess = () => useChats.setState(request.result, true);
  });
}

export function loadChats() {
  return (ready ??= initialize().catch((error) => {
    ready = undefined;
    throw error;
  }));
}

// An IndexedDB read/write transaction serializes the check and commit across windows.
// Only the window whose change committed may dispatch the resulting turns.
export async function editChat(
  id: string,
  change: (current: Chat | undefined) => Chat | null | undefined,
) {
  await loadChats();
  let next: Chat | null | undefined;
  if (typeof indexedDB === "undefined") {
    next = change(useChats.getState().find((c) => c.id === id));
  } else {
    await transaction("readwrite", (store) => {
      const read = store.get(id);
      read.onsuccess = () => {
        next = change(read.result);
        if (next === null) store.delete(id);
        else if (next) store.put(next);
      };
    });
  }
  if (next !== undefined) {
    publish(id, next);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is already origin scoped.
    channel?.postMessage(id);
  }
  return next;
}
