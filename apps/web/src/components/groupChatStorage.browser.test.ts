import { expect, it } from "vite-plus/test";
import { editChat, groupStore, loadChats, useChats } from "./groupChatStorage";

it("upgrades a transcript, catches up missed appends and serializes concurrent edits", async () => {
  const id = "room";
  const first = { author: "", text: "First" };
  const name = "t3code:group-chats";
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () =>
      open.result
        .createObjectStore("chats", { keyPath: "id" })
        .add({ id, messages: [first], members: [], pending: [] });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      open.result.close();
      resolve();
    };
  });
  const channel = new BroadcastChannel(name);
  const transaction = groupStore("chats");
  try {
    await loadChats();
    const messages = () => useChats.getState().find((c) => c.id === id)!.messages;
    const original = messages()[0];
    expect(original).toEqual(first);
    await editChat(id, (c) => ({ ...c!, muted: true }));
    expect(messages()[0]).toBe(original);

    // Another window committed two messages before this window received a notification.
    await transaction("readwrite", (store) => {
      const read = store.get(id);
      read.onsuccess = () => {
        const rows = store.transaction.objectStore("messages");
        rows.add({ ...first, text: "Second" }, [id, 1]);
        rows.add({ ...first, text: "Third" }, [id, 2]);
        store.put({ ...read.result, count: 3 });
      };
    });
    await new Promise<void>((resolve) => {
      const stop = useChats.subscribe(() => {
        stop();
        resolve();
      });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Origin scoped BroadcastChannel.
      channel.postMessage(id);
    });
    expect(messages()[0]).toBe(original);
    await Promise.all(
      ["Fourth", "Fifth"].map((text) =>
        editChat(id, (c) => ({ ...c!, messages: [...c!.messages, { ...first, text }] })),
      ),
    );
    expect(messages().map((m) => m.text)).toEqual(["First", "Second", "Third", "Fourth", "Fifth"]);
    await editChat(id, () => null);
    let remaining;
    await transaction("readonly", (store) => {
      const count = store.transaction.objectStore("messages").count();
      count.onsuccess = () => {
        remaining = count.result;
      };
    });
    expect(remaining).toBe(0);
  } finally {
    channel.close();
    indexedDB.deleteDatabase(name);
  }
});
