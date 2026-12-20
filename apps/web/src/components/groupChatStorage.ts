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
      const open = indexedDB.open(database, name === "chats" ? 2 : 1);
      open.onupgradeneeded = ({ oldVersion }) => {
        const db = open.result;
        if (name === "files") {
          db.createObjectStore(name);
          return;
        }
        db.createObjectStore("messages");
        if (!oldVersion) {
          db.createObjectStore(name, { keyPath: "id" });
          return;
        }
        const store = open.transaction!.objectStore(name);
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          if (!cursor.result) return;
          writeChat(store, cursor.result.value, 0);
          cursor.result.continue();
        };
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        let tx: IDBTransaction | undefined;
        try {
          tx = db.transaction(name === "chats" ? [name, "messages"] : name, mode);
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

type Header = Omit<Chat, "messages"> & { count: number };
const range = (id: string, from = 0) => IDBKeyRange.bound([id, from], [id, Infinity]);

// Transcript order is append-only. Bubble order is separate because replies can finish out of order.
function writeChat(store: IDBObjectStore, { messages, ...header }: Chat, from: number) {
  const rows = store.transaction.objectStore("messages");
  for (let i = from; i < messages.length; i++) rows.add(messages[i], [header.id, i]);
  store.put({ ...header, count: messages.length } satisfies Header);
}

function hydrate(store: IDBObjectStore, { count, ...header }: Header, done: (chat: Chat) => void) {
  const cached = useChats.getState().find((c) => c.id === header.id)?.messages ?? [];
  if (cached.length === count) return done({ ...header, messages: cached });
  const prefix = cached.length < count ? cached : [];
  const rows = store.transaction.objectStore("messages").getAll(range(header.id, prefix.length));
  rows.onsuccess = () => done({ ...header, messages: prefix.concat(rows.result) });
}

function readChat(store: IDBObjectStore, id: string, done: (chat: Chat | undefined) => void) {
  const read = store.get(id);
  read.onsuccess = () => (read.result ? hydrate(store, read.result, done) : done(undefined));
}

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
          if (existing.result === undefined) writeChat(store, chat, 0);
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
        readChat(store, data, (chat) => publish(data, chat ?? null));
      });
    };
  }
  const chats: Chat[] = [];
  await transaction("readonly", (store) => {
    const request = store.getAll();
    request.onsuccess = () => {
      for (const header of request.result) hydrate(store, header, (chat) => chats.push(chat));
    };
  });
  useChats.setState(chats, true);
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
      readChat(store, id, (current) => {
        next = change(current);
        if (next === null) {
          store.delete(id);
          store.transaction.objectStore("messages").delete(range(id));
        } else if (next) writeChat(store, next, current?.messages.length ?? 0);
      });
    });
  }
  if (next !== undefined) {
    publish(id, next);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is already origin scoped.
    channel?.postMessage(id);
  }
  return next;
}
