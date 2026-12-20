import type { ChatAttachment } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import {
  useComposerDraftStore,
  type ComposerImageAttachment,
  type ComposerFileAttachment,
} from "../composerDraftStore";
import type { ScopedThreadRef } from "@t3tools/contracts";

export type GroupFile = ComposerImageAttachment | ComposerFileAttachment;

export function metadata({ id, type, name, sizeBytes, mimeType }: GroupFile): ChatAttachment {
  return { id, type, name, sizeBytes, mimeType };
}

// The parent has no server thread to own assets. Keep bytes separate from transcript updates.
async function filesTransaction(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("t3code:group-chat-files", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("files", mode);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      run(tx.objectStore("files"));
    });
  } finally {
    db.close();
  }
}

export function storeGroupFiles(files: GroupFile[]) {
  return filesTransaction("readwrite", (store) => {
    for (const item of files) store.put(item.file, item.id);
  });
}
export function deleteGroupFiles(ids: string[]) {
  if (ids.length)
    void filesTransaction("readwrite", (store) => {
      for (const id of ids) store.delete(id);
    }).catch(() => {});
}

export function useGroupFileUrls(ids: string[]) {
  const key = JSON.stringify(ids);
  const [urls, setUrls] = useState(new Map<string, string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the object URLs for the local files visible in this chat.
  useEffect(() => {
    if (key === "[]") return;
    const files = new Map<string, File>();
    let closed = false;
    void filesTransaction("readonly", (store) => {
      for (const id of JSON.parse(key)) {
        const read = store.get(id);
        read.onsuccess = () => {
          if (read.result instanceof File) files.set(id, read.result);
        };
      }
    })
      .then(() => {
        if (closed) return;
        const loaded = new Map<string, string>();
        for (const [id, file] of files) loaded.set(id, URL.createObjectURL(file));
        setUrls(loaded);
      })
      .catch(() => {});
    return () => {
      closed = true;
    };
  }, [key]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Revoke URLs when their rendered attachments leave the timeline.
  useEffect(
    () => () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
    },
    [urls],
  );
  return urls;
}

export function useGroupDraftFiles(
  target: ScopedThreadRef,
  files: readonly ComposerFileAttachment[],
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Rehydrate non-image draft files and release the saved bytes when removed or sent.
  useEffect(() => {
    const key = "draft/" + target.threadId;
    if (!files.length) {
      deleteGroupFiles([key]);
      return;
    }
    void filesTransaction("readwrite", (store) => {
      const request = store.get(key);
      request.onsuccess = () => {
        const previous: Map<string, File> = request.result ?? new Map();
        const next = new Map<string, File>();
        for (const item of files) {
          const bytes = item.file ?? previous.get(item.id);
          if (!bytes) continue;
          next.set(item.id, bytes);
          if (!item.file) useComposerDraftStore.getState().restoreFileBytes(target, item.id, bytes);
        }
        store.put(next, key);
      };
    }).catch(() => {});
  }, [target, files]);
}
