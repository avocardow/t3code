import { EnvironmentId, MessageId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import * as transport from "./groupChatTransport";

import * as runtime from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { orchestrationEnvironment } from "../state/orchestration";

import * as session from "../state/session";
import * as entities from "../state/entities";
import { makeThreadFixture } from "../test-fixtures";

import * as room from "./groupChat";
const dispatch = vi.fn();
const snapshot = vi.fn();
const remote = EnvironmentId.make("remote");
const group = { id: "room", name: "Design" };
beforeEach(() => {
  const previous = room.useChats.getState();
  dispatch.mockClear();
  vi.spyOn(runtime, "runAtomCommand").mockImplementation(async (_registry, command, target) =>
    AsyncResult.success(
      command === orchestrationEnvironment.v2.dispatchCommand ? dispatch(target) : snapshot(target),
    ),
  );
  return () => {
    vi.restoreAllMocks();
    room.useChats.setState(previous, true);
  };
});

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const ref = { environmentId, threadId };
const messageId = MessageId.make("group");
const threads = [environmentId, remote].map((host, i) => ({
  ...makeThreadFixture({ environmentId: host, id: threadId, title: i ? "Windows" : "Mac" }),
  group,
}));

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
  expect(await transport.readGroupContext(ref)).toMatchObject({
    usedTokens: 250,
    usedPercentage: 25,
  });
  expect(snapshot.mock.lastCall?.[0].input.fields).not.toContain("messages");
  expect(snapshot.mock.lastCall?.[0].input.fields).not.toContain("turnItems");
});

const attachment = {
  type: "file",
  name: "notes.txt",
  mimeType: "text/plain",
  id: "upload-id",
  sizeBytes: 5,
} as const;
it("queues a separate turn even when the thread is busy", async () => {
  await transport.sendGroupTurn(ref, "question", messageId, [attachment]);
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
const empty = { runs: [], messages: [], turnItems: [] };
function mockTurn(status: string, turnItems: unknown[]) {
  snapshot.mockReturnValueOnce({ ...empty, runs: [{ ...run, status }], turnItems });
}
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
  expect(await transport.readGroupTurn(ref, messageId)).toEqual({
    status: "done",
    text: "answer",
    runId: run.id,
    providerThreadId: run.providerThreadId,
    tokens: 42,
    model: "writing-model",
  });
});
it("withholds a reply after a private steer on the same run", async () => {
  mockTurn("completed", [
    prompt,
    { ...prompt, messageId: "private", inputIntent: "steer" },
    answer,
  ]);
  expect(await transport.readGroupTurn(ref, messageId)).toEqual({ status: "failed", text: "" });
});
it("does not publish an answer until the run completes", async () => {
  mockTurn("running", [prompt, answer]);
  expect(await transport.readGroupTurn(ref, messageId)).toEqual({ status: "pending", text: "" });
});
it.each([
  ["queued", "queued-run.cancel"],
  ["running", "run.interrupt"],
])("cancels only the matching %s run", async (status, type) => {
  snapshot.mockReturnValueOnce({
    runs: [
      { ...run, status },
      { ...run, id: "other", userMessageId: "private", status: "running" },
    ],
    messages: [],
    turnItems: [prompt],
  });
  await transport.cancelGroupTurn(ref, messageId);
  expect(dispatch.mock.calls).toEqual([
    [{ environmentId, input: { type, commandId: expect.any(String), threadId, runId: run.id } }],
  ]);
});
it("leaves a private steer running when a group request is stopped", async () => {
  mockTurn("running", [prompt, { ...prompt, messageId: "private" }, answer]);
  await transport.cancelGroupTurn(ref, messageId);
  expect(dispatch).not.toHaveBeenCalled();
});

it("waits when the first shell read races ahead of dispatch", async () => {
  snapshot.mockReturnValueOnce(empty);
  expect(await transport.readGroupTurn(ref, messageId)).toEqual({ status: "pending", text: "" });
});

it("offers recovery for a missing dispatch without retrying a queued turn", async () => {
  snapshot.mockReturnValueOnce(empty);
  expect((await transport.readGroupTurn(ref, messageId, true)).status).toBe("missing");
  mockTurn("queued", []);
  expect((await transport.readGroupTurn(ref, messageId, true)).status).toBe("pending");
});

it("consumes whole names and routes each mention only once", async () => {
  const members = ["Review @Backend", "Backend", "Review"].map((handle) => ({
    handle,
    environmentId,
    id: ThreadId.make(handle),
  }));
  expect(room.mentionedMembers(members, "> @Backend\n`code @Review`\n~~~\n@Review\n~~~")).toEqual(
    [],
  );
  expect(room.expandEveryone(members, "> @everyone")).toBe("> @everyone");
  expect(room.expandEveryone(members.slice(1), "@everyone!")).toBe("@Backend @Review!");
  expect(room.mentionedMembers(members, "FYI a@Backend")).toEqual([]);
  expect(room.mentionedMembers(members, "@Review @Backend please check @Review @Backend")).toEqual([
    members[0],
  ]);
  expect(room.mentionedMembers(members, "@Backend @Review!")).toEqual([members[1], members[2]]);
});

it("includes the full ended chat on each participant's next request, even for a silent member", async () => {
  vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
  const other = { environmentId: remote, threadId };
  await room.registerChat(group, threads);
  const participant = { environmentId, id: ThreadId.make("visitor"), title: "Guest" };
  const guest = { environmentId, threadId: participant.id };
  await room.changeParticipants("room", [participant], false);
  await room.postMessage("room", "Start");
  await room.changeParticipants("room", [participant], true);
  await room.postMessage("room", "Finish");
  expect(await room.groupHistory(ref)).toEqual([]);
  const left = await room.groupHistory(guest);
  expect(left[0]?.messages.map((m) => m.text)).toEqual(["Start"]);
  await room.acknowledgeHistory(left, guest);
  expect(await room.groupHistory(guest)).toEqual([]);
  await room.endChat("room");
  const history = await room.groupHistory(ref);
  expect(room.withGroupHistory(history, "Continue")).toContain("Human: Start\n\nHuman: Finish");
  await room.acknowledgeHistory(history, ref);
  expect(await room.groupHistory(ref)).toEqual([]);
  expect(room.withGroupHistory(await room.groupHistory(other), "Continue")).toContain(
    "Human: Start\n\nHuman: Finish",
  );
});

it("routes identical thread IDs to their own servers with server-local uploads", async () => {
  vi.spyOn(entities, "readThreadShell").mockImplementation(
    (ref) =>
      threads.find((t) => t.environmentId === ref.environmentId && t.id === ref.threadId) ?? null,
  );
  const permission = vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);

  await room.registerChat(group, threads);
  await room.postMessage(group.id, "@Windows hello");
  const pending = () => room.activeChat(group.id)!.pending;
  const first = pending()[0]!;
  expect(room.hasGroupTurn(ref)).toBe(false);
  expect(room.hasGroupTurn({ environmentId: remote, threadId })).toBe(true);
  const uploads = new Map(
    threads.map(({ environmentId }) => [
      environmentId,
      [{ ...attachment, id: "upload-" + environmentId }],
    ]),
  );
  dispatch.mockClear();
  await room.postMessage(group.id, "@Mac @Windows review", { uploads });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]?.[0].environmentId).toBe(environmentId);
  snapshot.mockReturnValueOnce(empty);
  await room.stopChat(group.id, { messageId: first.messageId });
  expect(dispatch).toHaveBeenCalledTimes(2);
  for (const [host, attachments] of uploads)
    expect(dispatch).toHaveBeenCalledWith({
      environmentId: host,
      input: expect.objectContaining({ threadId, attachments }),
    });
  const mac = pending().find((p) => p.environmentId === environmentId)!;
  const windows = pending().filter((p) => p.environmentId === remote);
  snapshot.mockReturnValueOnce(empty);
  await room.stopChat(group.id, { messageId: mac.messageId });
  expect(pending()).toEqual(windows);
  expect(room.hasGroupTurn(ref)).toBe(false);
  expect(room.hasGroupTurn({ environmentId: remote, threadId })).toBe(true);
  snapshot.mockReturnValueOnce(empty);
  await room.stopChat(group.id);
  permission.mockImplementation((host) => host !== remote);
  const failed = new Promise<void>((resolve) => {
    const unsubscribe = room.useChats.subscribe((chats) => {
      if (!chats.find((c) => c.id === group.id)?.failed?.length) return;
      unsubscribe();
      resolve();
    });
  });
  await room.postMessage(group.id, "@everyone reconnect", { uploads });
  await failed;
  const retry = room.activeChat(group.id)!.failed![0]!;
  await room.postMessage(group.id, "Later note");
  permission.mockReturnValue(true);
  dispatch.mockClear();
  const resend = () => room.retryDelivery(group.id, retry.messageId);
  await Promise.all([resend(), resend()]);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith({
    environmentId: remote,
    input: expect.objectContaining({
      attachments: uploads.get(remote),
      text: expect.stringContaining("@Mac @Windows reconnect"),
    }),
  });
  expect(dispatch.mock.calls[0]?.[0].input.text).not.toContain("Later note");
});

it("sends only unseen context to a continuing session and restores the full transcript after handoff", async () => {
  const providerThreadId = ProviderThreadId.make("original");
  const read = vi.spyOn(entities, "readThreadShell");
  const messages = [
    { author: "", text: "Already seen" },
    { author: "Other", text: "New while working" },
    { author: "Writer", text: "Own answer", providerThreadId },
    { author: "", text: "Final note" },
  ];
  const member = { id: threadId, handle: "Writer", environmentId, providerThreadId, through: 1 };
  const chat = { ...group, environmentId, ended: true, pending: [], messages, members: [member] };
  room.useChats.setState([chat], true);
  read.mockReturnValue(makeThreadFixture({ activeProviderThreadId: providerThreadId }));
  expect((await room.groupHistory(ref))[0]?.messages).toEqual([messages[1], messages[3]]);
  read.mockReturnValue(makeThreadFixture({ activeProviderThreadId: ProviderThreadId.make("new") }));
  expect((await room.groupHistory(ref))[0]?.messages).toEqual(messages);
});
