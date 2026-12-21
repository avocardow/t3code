import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { MessageId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { groupBy } from "effect/Array";
import { some } from "effect/Iterable";
import { pick } from "effect/Struct";
import type { Mutable } from "effect/Types";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import {
  useComposerDraftStore,
  type ComposerImageAttachment,
  type ComposerFileAttachment,
} from "../composerDraftStore";
import { deletePendingUpload } from "../lib/attachmentUploadQueue";
import type { Chat, ChatEntry, Member } from "./groupChat";

const legacyKey = "t3.groupChats.v1";
export const useChats = create<ChatEntry[]>(() => []);
let ready: Promise<void> | undefined;
let channel: BroadcastChannel | undefined;

// Keep dependent requests in the same transaction, including during an upgrade.
function onResult<T>(request: IDBRequest<T>, accept: (value: T) => void) {
  request.onsuccess = () => accept(request.result);
}

export function groupStore(name: "chats" | "files") {
  const history = name === "chats";
  const database = history ? "t3code:group-chats" : "t3code:group-chat-files";
  return <A>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => A) =>
    new Promise<A>((resolve, reject) => {
      const open = indexedDB.open(database, history ? 2 : 1);
      open.onupgradeneeded = ({ oldVersion }) => {
        const db = open.result;
        if (history) db.createObjectStore("messages");
        if (!oldVersion) {
          db.createObjectStore(name, history ? { keyPath: "id" } : undefined);
          return;
        }
        const store = open.transaction!.objectStore(name);
        onResult(store.openCursor(), (cursor) => {
          if (!cursor) return;
          writeChat(store, cursor.value, 0);
          cursor.continue();
        });
      };
      open.onerror = () => reject(open.error);
      onResult(open, (db) => {
        let tx: IDBTransaction | undefined;
        try {
          tx = db.transaction(history ? [name, "messages"] : name, mode);
          tx.onabort = () => reject(tx?.error);
          const value = run(tx.objectStore(name));
          tx.oncomplete = () => resolve(value);
        } catch (error) {
          tx?.abort();
          reject(error);
        } finally {
          db.close();
        }
      });
    });
}

const transaction = groupStore("chats");

export const memberRef = (m: Pick<Member, "environmentId" | "id">) =>
  scopeThreadRef(m.environmentId, m.id);

type StoredChat = Omit<Chat, "roster"> & { members: Member[]; former?: Member[] };
type Header = Omit<StoredChat, "messages"> & { count: number };
const range = (id: string, from = 0) => IDBKeyRange.bound([id, from], [id, Infinity]);

// Transcript order is append-only. Bubble order is separate because replies can finish out of order.
function writeChat(store: IDBObjectStore, { messages, ...header }: StoredChat, from: number) {
  const rows = store.transaction.objectStore("messages");
  for (let i = from; i < messages.length; i++) rows.add(messages[i], [header.id, i]);
  store.put({ ...header, count: messages.length } satisfies Header);
}

function decodeHeader({ members, former = [], ...header }: Header) {
  const roster = new Map<string, Member>();
  for (const m of members.concat(former)) {
    m.environmentId ??= header.environmentId;
    m.accent ??= roster.size;
    roster.set(threadKey(memberRef(m)), m);
  }
  return { ...header, roster };
}

// Keep both transcripts while a navigation is in flight. A cross-window write can land mid-load.
const visibleChats = new Set<string>();
const cachedChat = (id: string) => useChats.getState().find((c) => c.id === id);

function readChat(
  store: IDBObjectStore,
  id: string,
  transcript: boolean,
  done: (chat: ChatEntry | undefined) => void,
) {
  onResult(store.get(id), (header: Header | undefined) => {
    if (!header) return done(undefined);
    const chat = decodeHeader(header);
    const cached = cachedChat(id)?.messages;
    if (!transcript && !cached) return done(chat);
    const { count, ...rest } = chat;
    const prefix = cached && cached.length <= count ? cached : [];
    const from = prefix.length;
    if (from === count) return done({ ...rest, messages: prefix });
    const rows = store.transaction.objectStore("messages");
    onResult(rows.getAll(range(id, from)), (messages: Mutable<Chat["messages"][number]>[]) => {
      for (const [i, row] of messages.entries()) {
        row.position ??= from + i;
        row.id ??= MessageId.make(id + "-" + (from + i));
        row.createdAt ??= "";
      }
      done({ ...rest, messages: from ? prefix.concat(messages) : messages });
    });
  });
}

function retained(chat: ChatEntry): ChatEntry {
  if (!chat.messages || chat.pending.length || visibleChats.has(chat.id)) return chat;
  if (typeof indexedDB === "undefined") return chat;
  const { messages, ...header } = chat;
  return { ...header, count: messages.length };
}

function publish(id: string, chat: ChatEntry | null) {
  const others = useChats.getState().filter((c) => c.id !== id);
  useChats.setState(chat ? [retained(chat), ...others] : others, true);
}

async function initialize() {
  if (typeof indexedDB === "undefined") return;
  const old = localStorage.getItem(legacyKey);
  if (old) {
    const chats: StoredChat[] = JSON.parse(old);
    await transaction("readwrite", (store) => {
      for (const chat of chats) {
        chat.read ??= chat.messages.length;
        onResult(store.getKey(chat.id), (key) => {
          if (key === undefined) writeChat(store, chat, 0);
        });
      }
    });
    localStorage.removeItem(legacyKey);
  }
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel("t3code:group-chats");
    channel.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      void transaction("readonly", (store) => {
        readChat(store, data, false, (chat) => publish(data, chat ?? null));
      });
    };
  }
  const headers = await transaction("readonly", (store) => store.getAll());
  useChats.setState(headers.result.map(decodeHeader), true);
}

export function loadChats() {
  return (ready ??= initialize().catch((error) => {
    ready = undefined;
    throw error;
  }));
}

export async function loadChat(id: string, open = false) {
  await loadChats();
  if (open) visibleChats.add(id);
  const entry = cachedChat(id);
  if (entry?.messages) return entry;
  if (typeof indexedDB === "undefined") return;
  let chat: Chat | undefined;
  await transaction("readonly", (store) => {
    readChat(store, id, true, (loaded) => {
      if (loaded?.messages) chat = loaded;
      if (open) publish(id, chat ?? null);
    });
  });
  return chat;
}

export function retainChat(id?: string) {
  if (id && visibleChats.size === 1 && visibleChats.has(id)) return;
  visibleChats.clear();
  if (id) visibleChats.add(id);
  const chats = useChats.getState();
  const next = chats.map(retained);
  if (next.some((chat, i) => chat !== chats[i])) useChats.setState(next, true);
}

// Participants on one server share a single upload for the same transcript entry.
function uploads(chat: ChatEntry | null | undefined) {
  const batches = new Map<string, Chat["pending"][number]>();
  if (!chat || chat.ended) return batches;
  for (const turns of [chat.pending, chat.failed ?? []])
    for (const turn of turns)
      if (turn.attachments?.length) batches.set(turn.environmentId + ":" + turn.through, turn);
  return batches;
}

// An IndexedDB read/write transaction serializes the check and commit across windows.
// Only the window whose change committed may dispatch the resulting turns.
export async function editChat(
  id: string,
  change: (current: ChatEntry | undefined) => ChatEntry | null | undefined,
  transcript = true,
) {
  await loadChats();
  let before: ChatEntry | undefined;
  let next: ChatEntry | null | undefined;
  if (typeof indexedDB === "undefined") {
    before = cachedChat(id);
    next = change(before);
  } else {
    await transaction("readwrite", (store) => {
      readChat(store, id, transcript, (current) => {
        before = current;
        next = change(current);
        if (next === null) {
          store.delete(id);
          store.transaction.objectStore("messages").delete(range(id));
        } else if (next) {
          const { roster, ...chat } = next;
          const { members = [], former = [] } = groupBy(roster.values(), (m) =>
            m.leftAt === undefined ? "members" : "former",
          );
          if (chat.messages)
            writeChat(store, { ...chat, members, former }, current?.messages?.length ?? 0);
          else store.put({ ...chat, members, former } satisfies Header);
        }
      });
    });
  }
  if (next !== undefined) {
    publish(id, next);
    const released = uploads(before);
    if (released.size) for (const key of uploads(next).keys()) released.delete(key);
    for (const { environmentId, attachments } of released.values())
      for (const file of attachments!) deletePendingUpload(environmentId, file.id);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is already origin scoped.
    channel?.postMessage(id);
    if (before?.messages && next === null)
      await deleteFiles(["draft/" + id, ...fileIds(before.messages)]);
    else if (next?.ended && !before?.ended) void deleteFiles(["draft/" + id]);
  }
  return next;
}

export async function clearGroupChatsEnvironment(environmentId: EnvironmentId) {
  await loadChats();
  for (const chat of useChats.getState()) {
    if (!some(chat.roster.values(), (m) => m.environmentId === environmentId)) continue;
    await editChat(chat.id, () => null);
  }
}

// The parent has no server thread to own assets. Keep bytes separate from transcript updates.
const filesTransaction = groupStore("files");

export async function storeFiles(files: (ComposerImageAttachment | ComposerFileAttachment)[]) {
  await filesTransaction("readwrite", (store) => {
    for (const item of files) store.put(item.file, item.id);
  });
  return files.map(pick(["id", "type", "name", "sizeBytes", "mimeType"]));
}

export function deleteFiles(ids: string[]) {
  if (ids.length && typeof indexedDB !== "undefined")
    return filesTransaction("readwrite", (store) => {
      for (const id of ids) store.delete(id);
    }).catch(() => {});
}

function fileIds(messages: Chat["messages"], from = 0) {
  const ids: string[] = [];
  for (let i = from; i < messages.length; i++) {
    const files = messages[i]!.attachments;
    if (files) for (const file of files) ids.push(file.id);
  }
  return ids;
}

export function useFileUrls(messages: Chat["messages"]) {
  const [urls, setUrls] = useState(() => new Map<string, string>());
  const cache = useRef<{ through: number; urls: Map<string, string> } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A conversation owns its blob URLs until it unmounts.
  useEffect(() => {
    const loaded = new Map<string, string>();
    cache.current = { through: 0, urls: loaded };
    return () => {
      cache.current = null;
      for (const url of loaded.values()) URL.revokeObjectURL(url);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read only attachments appended since the last IndexedDB batch.
  useEffect(() => {
    const batch = cache.current!;
    const ids = fileIds(messages, batch.through);
    batch.through = messages.length;
    if (!ids.length) return;
    void filesTransaction("readonly", (store) => ids.map((id) => [id, store.get(id)] as const))
      .then((reads) => {
        if (cache.current !== batch) return;
        for (const [id, read] of reads)
          if (read.result instanceof File && !batch.urls.has(id))
            batch.urls.set(id, URL.createObjectURL(read.result));
        setUrls(new Map(batch.urls));
      })
      .catch(() => {});
  }, [messages]);
  return urls;
}

export function useDraftFiles(target: ScopedThreadRef, files: readonly ComposerFileAttachment[]) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Rehydrate non-image draft files and release the saved bytes when removed or sent.
  useEffect(() => {
    const key = "draft/" + target.threadId;
    void filesTransaction("readwrite", (store) => {
      if (!files.length) return store.delete(key);
      const next = new Map<string, File>();
      for (const { id, file } of files) if (file) next.set(id, file);
      if (next.size === files.length) return store.put(next, key);
      onResult(store.get(key), (previous: Map<string, File> | undefined) => {
        for (const { id, file } of files) {
          const bytes = !file && previous?.get(id);
          if (!bytes) continue;
          next.set(id, bytes);
          useComposerDraftStore.getState().restoreFileBytes(target, id, bytes);
        }
        store.put(next, key);
      });
    }).catch(() => {});
  }, [target, files]);
}
