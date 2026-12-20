import { groupStore } from "./groupChatStorage";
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
const filesTransaction = groupStore("files");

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
  const [urls, setUrls] = useState(() => new Map<string, string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the object URLs for the local files visible in this chat.
  useEffect(() => {
    const loaded = new Map<string, string>();
    let closed = false;
    if (key !== "[]")
      void filesTransaction("readonly", (store) => {
        for (const id of JSON.parse(key)) {
          const read = store.get(id);
          read.onsuccess = () => {
            if (!closed && read.result instanceof File)
              loaded.set(id, URL.createObjectURL(read.result));
          };
        }
      })
        .then(() => {
          if (!closed) setUrls(loaded);
        })
        .catch(() => {});
    return () => {
      closed = true;
      for (const url of loaded.values()) URL.revokeObjectURL(url);
    };
  }, [key]);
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
