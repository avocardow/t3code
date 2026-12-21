import { MessageId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import * as storage from "./groupChatStorage";

it("upgrades a transcript, catches up missed appends and serializes concurrent edits", async () => {
  const id = "room";
  const first = { author: "", text: "First" };
  const name = "t3code:group-chats";
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    const chats = open.result.createObjectStore("chats", { keyPath: "id" });
    chats.add({ id, messages: [first], members: [], pending: [] });
  };
  await new Promise<void>((resolve, reject) => {
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve();
  });
  open.result.close();
  const channel = new BroadcastChannel(name);
  const transaction = storage.groupStore("chats");
  try {
    await storage.loadChats();
    const entry = () => storage.useChats.getState().find((c) => c.id === id)!;
    const messages = () => entry().messages!;
    expect(entry()).toMatchObject({ count: 1 });
    expect(messages()).toBeUndefined();
    await storage.editChat(id, (c) => ({ ...c!, muted: true }), false);
    expect(messages()).toBeUndefined();
    await storage.loadChat(id, true);
    const original = messages()[0]!;
    expect(original).toEqual({ ...first, position: 0, id: "room-0", createdAt: "" });
    await storage.editChat(id, (c) => ({ ...c!, muted: false }), false);
    storage.retainChat(id);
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
    const changed = Promise.withResolvers<void>();
    const stop = storage.useChats.subscribe(() => changed.resolve());
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Origin scoped BroadcastChannel.
    channel.postMessage(id);
    await changed.promise;
    stop();
    expect(messages()[0]).toBe(original);

    const append = (text: string) =>
      storage.editChat(id, (chat) => {
        if (!chat?.messages) throw new Error("Missing transcript");
        const position = chat.messages.length;
        const message = { ...original, id: MessageId.make(text), text, position };
        return { ...chat, messages: [...chat.messages, message] };
      });
    await Promise.all([append("Fourth"), append("Fifth")]);
    expect(messages().map((m) => m.text)).toEqual(["First", "Second", "Third", "Fourth", "Fifth"]);
    storage.retainChat("another");
    expect(messages()).toBeUndefined();
    expect((await storage.loadChat(id))?.messages).toHaveLength(5);
    expect(messages()).toBeUndefined();
    await storage.editChat(id, () => null);
    const remaining = await transaction("readonly", (store) =>
      store.transaction.objectStore("messages").count(),
    );
    expect(remaining.result).toBe(0);
  } finally {
    storage.retainChat();
    channel.close();
    indexedDB.deleteDatabase(name);
  }
});
