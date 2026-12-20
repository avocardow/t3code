import { EnvironmentId, MessageId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
  sendGroupTurn,
  cancelGroupTurn,
  readGroupTurn,
  readGroupContext,
} from "./groupChatTransport";

import * as runtime from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { orchestrationEnvironment } from "../state/orchestration";

const dispatch = vi.fn();
const snapshot = vi.fn();
beforeEach(() => {
  const rpc = vi
    .spyOn(runtime, "runAtomCommand")
    .mockImplementation(async (_registry, command, target) =>
      AsyncResult.success(
        command === orchestrationEnvironment.v2.dispatchCommand
          ? dispatch(target)
          : snapshot(target),
      ),
    );
  return () => rpc.mockRestore();
});

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const ref = { environmentId, threadId };
const messageId = MessageId.make("group");

it("reads a participant's current context without requesting its conversation", async () => {
  const tokenUsage = { usedTokens: 250, maxTokens: 1000, updatedAt: "2026-12-20T08:00:00Z" };
  snapshot.mockReturnValueOnce({
    thread: { activeProviderThreadId: "active" },
    providerThreads: [{ id: "active" }],
    providerTurns: [
      { providerThreadId: "active", tokenUsage },
      { providerThreadId: "previous", tokenUsage: { ...tokenUsage, usedTokens: 999 } },
    ],
    runs: [],
    attempts: [],
  });
  expect(await readGroupContext(ref)).toMatchObject({ usedTokens: 250, usedPercentage: 25 });
  expect(snapshot.mock.lastCall?.[0].input.fields).not.toContain("messages");
  expect(snapshot.mock.lastCall?.[0].input.fields).not.toContain("turnItems");
});

it("queues a separate turn even when the thread is busy", async () => {
  const attachment = {
    type: "file",
    name: "notes.txt",
    mimeType: "text/plain",
    id: "upload-id",
    sizeBytes: 5,
  } as const;
  await sendGroupTurn(ref, "question", messageId, [attachment]);
  expect(dispatch).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({
      type: "message.dispatch",
      threadId,
      messageId,
      text: "question",
      attachments: [attachment],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
    }),
  });
});

const run = {
  threadId,
  id: "group-run",
  modelSelection: { model: "writing-model" },
  userMessageId: messageId,
  status: "completed",
  providerThreadId: "root",
};
const answer = {
  threadId,
  runId: run.id,
  providerThreadId: "root",
  type: "assistant_message",
  status: "completed",
  phase: "final_answer",
  streaming: false,
  text: "answer",
};
const prompt = { threadId, runId: run.id, type: "user_message", messageId };
it("returns only the completed root reply for this prompt", async () => {
  snapshot.mockReturnValueOnce({
    runs: [run],
    messages: [],
    providerTurns: [
      { id: "observed", tokenUsage: { inputTokens: 30, outputTokens: 12, usedTokens: 450 } },
    ],
    turnItems: [
      prompt,
      { ...answer, providerTurnId: "observed" },
      { ...answer, phase: "commentary", text: "progress" },
      { ...answer, providerThreadId: "child", text: "child reply" },
      { ...answer, runId: "other", text: "private" },
    ],
  });
  expect(await readGroupTurn(ref, messageId)).toEqual({
    status: "done",
    text: "answer",
    runId: run.id,
    providerThreadId: run.providerThreadId,
    tokens: 42,
    model: "writing-model",
  });
});
it("withholds a reply after a private steer on the same run", async () => {
  snapshot.mockReturnValueOnce({
    runs: [run],
    messages: [],
    turnItems: [prompt, { ...prompt, messageId: "private", inputIntent: "steer" }, answer],
  });
  expect(await readGroupTurn(ref, messageId)).toEqual({ status: "failed", text: "" });
});
it("does not publish an answer until the run completes", async () => {
  snapshot.mockReturnValueOnce({
    runs: [{ ...run, status: "running" }],
    messages: [],
    turnItems: [prompt, answer],
  });
  expect(await readGroupTurn(ref, messageId)).toEqual({ status: "pending", text: "" });
});
it.each([
  ["queued", "queued-run.cancel"],
  ["running", "run.interrupt"],
])("cancels only the matching %s run", async (status, type) => {
  dispatch.mockClear();
  snapshot.mockReturnValueOnce({
    runs: [
      { ...run, status },
      { ...run, id: "other", userMessageId: "private", status: "running" },
    ],
    messages: [],
    turnItems: [prompt],
  });
  await cancelGroupTurn(ref, messageId);
  expect(dispatch.mock.calls).toEqual([
    [{ environmentId, input: { type, commandId: expect.any(String), threadId, runId: run.id } }],
  ]);
});
it("leaves a private steer running when a group request is stopped", async () => {
  dispatch.mockClear();
  snapshot.mockReturnValueOnce({
    runs: [{ ...run, status: "running" }],
    messages: [],
    turnItems: [prompt, { ...prompt, messageId: "private" }, answer],
  });
  await cancelGroupTurn(ref, messageId);
  expect(dispatch).not.toHaveBeenCalled();
});

it("waits when the first shell read races ahead of dispatch", async () => {
  snapshot.mockReturnValueOnce({ runs: [], messages: [], turnItems: [] });
  expect(await readGroupTurn(ref, messageId)).toEqual({ status: "pending", text: "" });
});

it("offers recovery for a missing dispatch without retrying a queued turn", async () => {
  snapshot.mockReturnValueOnce({ runs: [], messages: [], turnItems: [] });
  expect((await readGroupTurn(ref, messageId, true)).status).toBe("missing");
  snapshot.mockReturnValueOnce({
    runs: [{ ...run, status: "queued" }],
    messages: [],
    turnItems: [],
  });
  expect((await readGroupTurn(ref, messageId, true)).status).toBe("pending");
});

it("consumes whole names and routes each mention only once", async () => {
  const { mentionedMembers, expandEveryone } = await import("./groupChat");
  const members = ["Review @Backend", "Backend", "Review"].map((handle) => ({
    handle,
    environmentId,
    id: ThreadId.make(handle),
  }));
  expect(mentionedMembers(members, "> @Backend\n`code @Review`\n~~~\n@Review\n~~~")).toEqual([]);
  expect(expandEveryone(members, "> @everyone")).toBe("> @everyone");
  expect(expandEveryone(members.slice(1), "@everyone!")).toBe("@Backend @Review!");
  expect(mentionedMembers(members, "FYI a@Backend")).toEqual([]);
  expect(mentionedMembers(members, "@Review @Backend please check @Review @Backend")).toEqual([
    members[0],
  ]);
  expect(mentionedMembers(members, "@Backend @Review!")).toEqual([members[1], members[2]]);
});

it("includes the full ended chat on each participant's next request, even for a silent member", async () => {
  const {
    changeParticipants,
    registerChat,
    postMessage,
    endChat,
    groupHistory,
    acknowledgeHistory,
    withGroupHistory,
    useChats,
  } = await import("./groupChat");
  const permission = vi
    .spyOn(await import("../state/session"), "readEnvironmentScope")
    .mockReturnValue(true);

  const previous = useChats.getState();
  try {
    const other = { environmentId: EnvironmentId.make("remote"), threadId };
    await registerChat(
      { id: "room", name: "Design" },
      [ref, other].map((r) => ({
        environmentId: r.environmentId,
        id: r.threadId,
        title: r.threadId,
      })),
    );
    const participant = { environmentId, id: ThreadId.make("visitor"), title: "Guest" };
    const guest = { environmentId, threadId: participant.id };
    await changeParticipants("room", [participant], false);
    await postMessage("room", "Start");
    await changeParticipants("room", [participant], true);
    await postMessage("room", "Finish");
    expect(await groupHistory(ref)).toEqual([]);
    const left = await groupHistory(guest);
    expect(left[0]?.messages.map((m) => m.text)).toEqual(["Start"]);
    await acknowledgeHistory(left, guest);
    expect(await groupHistory(guest)).toEqual([]);
    await endChat("room");
    const history = await groupHistory(ref);
    expect(withGroupHistory(history, "Continue")).toContain("Human: Start\n\nHuman: Finish");
    await acknowledgeHistory(history, ref);
    expect(await groupHistory(ref)).toEqual([]);
    expect(withGroupHistory(await groupHistory(other), "Continue")).toContain(
      "Human: Start\n\nHuman: Finish",
    );
  } finally {
    useChats.setState(previous, true);
    permission.mockRestore();
  }
});

it("routes identical thread IDs to their own servers with server-local uploads", async () => {
  const { retryDelivery, registerChat, postMessage, hasGroupTurn, useChats, stopChat, activeChat } =
    await import("./groupChat");
  const { makeThreadFixture } = await import("../test-fixtures");
  const group = { id: "multi", name: "Across machines" };
  const remote = EnvironmentId.make("remote");
  const threads = [environmentId, remote].map((host, i) => ({
    ...makeThreadFixture({ environmentId: host, id: threadId, title: i ? "Windows" : "Mac" }),
    group,
  }));
  const read = vi
    .spyOn(await import("../state/entities"), "readThreadShell")
    .mockImplementation(
      (ref) =>
        threads.find((t) => t.environmentId === ref.environmentId && t.id === ref.threadId) ?? null,
    );
  const permission = vi
    .spyOn(await import("../state/session"), "readEnvironmentScope")
    .mockReturnValue(true);

  const previous = useChats.getState();
  try {
    await registerChat(group, threads);
    await postMessage(group.id, "@Windows hello");
    const first = activeChat(group.id)!.pending[0]!;
    expect(hasGroupTurn(ref)).toBe(false);
    expect(hasGroupTurn({ environmentId: remote, threadId })).toBe(true);
    const uploads = new Map(
      threads.map((t) => [
        t.environmentId,
        [
          {
            type: "file" as const,
            id: "upload-" + t.environmentId,
            name: "note.txt",
            mimeType: "text/plain",
            sizeBytes: 10,
          },
        ],
      ]),
    );
    dispatch.mockClear();
    await postMessage(group.id, "@Mac @Windows review", { uploads });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0].environmentId).toBe(environmentId);
    snapshot.mockReturnValueOnce({ runs: [], messages: [], turnItems: [] });
    await stopChat(group.id, { messageId: first.messageId });
    expect(dispatch).toHaveBeenCalledTimes(2);
    for (const [host, attachments] of uploads)
      expect(dispatch).toHaveBeenCalledWith({
        environmentId: host,
        input: expect.objectContaining({ threadId, attachments }),
      });
    const mac = activeChat(group.id)!.pending.find((p) => p.environmentId === environmentId)!;
    const windows = activeChat(group.id)!.pending.filter((p) => p.environmentId === remote);
    snapshot.mockReturnValueOnce({ runs: [], messages: [], turnItems: [] });
    await stopChat(group.id, { messageId: mac.messageId });
    expect(activeChat(group.id)?.pending).toEqual(windows);
    expect(hasGroupTurn(ref)).toBe(false);
    expect(hasGroupTurn({ environmentId: remote, threadId })).toBe(true);
    snapshot.mockReturnValueOnce({ runs: [], messages: [], turnItems: [] });
    await stopChat(group.id);
    permission.mockImplementation((host) => host !== remote);
    const failed = new Promise<void>((resolve) => {
      const unsubscribe = useChats.subscribe((chats) => {
        if (!chats.find((c) => c.id === group.id)?.failed?.length) return;
        unsubscribe();
        resolve();
      });
    });
    await postMessage(group.id, "@everyone reconnect", { uploads });
    await failed;
    const retry = activeChat(group.id)!.failed![0]!;
    await postMessage(group.id, "Later note");
    permission.mockReturnValue(true);
    dispatch.mockClear();
    await Promise.all([
      retryDelivery(group.id, retry.messageId),
      retryDelivery(group.id, retry.messageId),
    ]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({
      environmentId: remote,
      input: expect.objectContaining({
        attachments: uploads.get(remote),
        text: expect.stringContaining("@Mac @Windows reconnect"),
      }),
    });
    expect(dispatch.mock.calls[0]?.[0].input.text).not.toContain("Later note");
  } finally {
    useChats.setState(previous, true);
    read.mockRestore();
    permission.mockRestore();
  }
});

it("sends only unseen context to a continuing session and restores the full transcript after handoff", async () => {
  const { groupHistory, useChats } = await import("./groupChat");
  const { makeThreadFixture } = await import("../test-fixtures");
  const previous = useChats.getState();
  const providerThreadId = ProviderThreadId.make("original");
  const read = vi.spyOn(await import("../state/entities"), "readThreadShell");
  try {
    const messages = [
      { author: "", text: "Already seen" },
      { author: "Other", text: "New while working" },
      { author: "Writer", text: "Own answer", providerThreadId },
      { author: "", text: "Final note" },
    ];
    useChats.setState(
      [
        {
          id: "room",
          name: "Team",
          environmentId,
          ended: true,
          pending: [],
          messages,
          members: [
            { id: threadId, handle: "Writer", environmentId, providerThreadId, through: 1 },
          ],
        },
      ],
      true,
    );
    read.mockReturnValue(makeThreadFixture({ activeProviderThreadId: providerThreadId }));
    expect((await groupHistory(ref))[0]?.messages).toEqual([messages[1], messages[3]]);
    read.mockReturnValue(
      makeThreadFixture({ activeProviderThreadId: ProviderThreadId.make("new") }),
    );
    expect((await groupHistory(ref))[0]?.messages).toEqual(messages);
  } finally {
    read.mockRestore();
    useChats.setState(previous, true);
  }
});
