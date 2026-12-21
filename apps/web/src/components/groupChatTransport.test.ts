import { EnvironmentId, MessageId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import * as transport from "./groupChatTransport";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as runtime from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { serverEnvironment } from "../state/server";
import { liveShellEnvironmentIdsAtom } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import { attachmentEnvironment } from "../state/attachments";
import { orchestrationEnvironment } from "../state/orchestration";

import * as session from "../state/session";
import * as entities from "../state/entities";
import { makeThreadFixture } from "../test-fixtures";

import * as room from "./groupChat";
const dispatch = vi.fn();
const empty = { runs: [], messages: [], turnItems: [] };
const snapshot = vi.fn();
const remove = vi.fn();
const remote = EnvironmentId.make("remote");
const group = { id: "room", name: "Design" };
const chat = () => room.activeChat(group.id)!;
beforeEach(() => {
  const previous = room.useChats.getState();
  dispatch.mockClear();
  snapshot.mockReset().mockReturnValue(empty);
  remove.mockClear();
  vi.spyOn(runtime, "runAtomCommand").mockImplementation(async (_registry, command, target) => {
    if (command === attachmentEnvironment.remove) return AsyncResult.success(remove(target));
    const run = command === orchestrationEnvironment.v2.dispatchCommand ? dispatch : snapshot;
    return AsyncResult.success(run(target));
  });
  return () => {
    vi.restoreAllMocks();
    room.useChats.setState(previous, true);
  };
});

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const ref = { environmentId, threadId };
const other = { environmentId: remote, threadId };
const messageId = MessageId.make("group");
const turn = { ...ref, messageId };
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
  const fields = snapshot.mock.lastCall?.[0].input.fields;
  expect(fields).not.toContain("messages");
  expect(fields).not.toContain("turnItems");
});

const attachment = {
  type: "file",
  name: "notes.txt",
  mimeType: "text/plain",
  id: "upload-id",
  sizeBytes: 5,
} as const;
it("queues a separate turn even when the thread is busy", async () => {
  await transport.sendGroupTurn({ ...turn, attachments: [attachment] }, "question");
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({
      type: "message.dispatch",
      threadId,
      messageId,
      commandId: messageId,
      text: "question",
      attachments: [attachment],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
    }),
  });
});

const sessionShell = (id: string) =>
  makeThreadFixture({ activeProviderThreadId: ProviderThreadId.make(id) });
const runId = "group-run";
const providerThreadId = "root";
const run = { threadId, id: runId, userMessageId: messageId, providerThreadId };
const answer = {
  threadId,
  runId,
  providerThreadId,
  type: "assistant_message",
  status: "completed",
  phase: "final_answer",
  streaming: false,
  text: "answer",
};
const prompt = { threadId, runId, type: "user_message", messageId };
const privateMessage = { ...prompt, messageId: "private" };
function mockTurn(status: string, turnItems: unknown[]) {
  const otherRun = { ...run, id: "other", userMessageId: "private", status: "running" };
  snapshot.mockReturnValueOnce({ ...empty, runs: [{ ...run, status }, otherRun], turnItems });
}
it("returns only the completed root reply for this prompt", async () => {
  snapshot.mockReturnValueOnce({
    runs: [{ ...run, status: "completed", modelSelection: { model: "writing-model" } }],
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
  expect(await transport.readGroupTurn(turn)).toEqual({
    status: "done",
    text: "answer",
    runId,
    providerThreadId,
    tokens: 42,
    model: "writing-model",
  });
});
it("withholds a reply after a private steer on the same run", async () => {
  mockTurn("completed", [prompt, { ...privateMessage, inputIntent: "steer" }, answer]);
  expect(await transport.readGroupTurn(turn)).toEqual({ status: "failed", text: "" });
});
it("does not publish an answer until the run completes", async () => {
  mockTurn("running", [prompt, answer]);
  expect(await transport.readGroupTurn(turn)).toEqual({ status: "pending", text: "" });
});
it.each([
  ["queued", "queued-run.cancel"],
  ["running", "run.interrupt"],
])("cancels only the matching %s run", async (status, type) => {
  mockTurn(status, [prompt]);
  await transport.cancelGroupTurn(turn);
  expect(dispatch.mock.calls).toEqual([
    [{ environmentId, input: { type, commandId: expect.any(String), threadId, runId } }],
  ]);
});
it("leaves a private steer running when a group request is stopped", async () => {
  mockTurn("running", [prompt, privateMessage, answer]);
  await transport.cancelGroupTurn(turn);
  expect(dispatch).not.toHaveBeenCalled();
});

it("waits when the first shell read races ahead of dispatch", async () => {
  expect(await transport.readGroupTurn(turn)).toEqual({ status: "pending", text: "" });
});

it("offers recovery for a missing dispatch without retrying a queued turn", async () => {
  expect((await transport.readGroupTurn(turn, true)).status).toBe("missing");
  mockTurn("queued", []);
  expect((await transport.readGroupTurn(turn, true)).status).toBe("pending");
});

it("resumes a claimed request without a mounted chat or a second dispatch", async () => {
  vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
  const shell = { ...threads[0]!, activeProviderThreadId: ProviderThreadId.make(providerThreadId) };
  vi.spyOn(entities, "readThreadShell").mockReturnValue(shell);
  await room.registerChat(group, threads);
  await room.postMessage(group.id, "@Mac hello");
  const messageId = chat().pending[0]!.messageId;
  snapshot.mockReturnValue({
    ...empty,
    runs: [{ ...run, userMessageId: messageId, status: "completed" }],
    turnItems: [{ ...prompt, messageId }, answer],
  });
  const fixed = { skipInitialRun: true };
  const registry = AtomRegistry.make({
    initialValues: [
      [liveShellEnvironmentIdsAtom, new Set([environmentId]), fixed],
      [serverEnvironment.threadGroupsEnabledAtom(environmentId), false, fixed],
      [environmentThreadShells.quietThreadShellsAtom, [], fixed],
      [environmentThreadShells.quietThreadShellAtom(ref), shell, fixed],
    ],
  });
  const finished = Promise.withResolvers<void>();
  const unsubscribe = room.useChats.subscribe(() => {
    if (!chat().pending.length) finished.resolve();
  });
  try {
    room.startGroupChats(registry);
    await finished.promise;
    expect(chat().messages?.map((m) => m.text)).toEqual(["@Mac hello", "answer"]);
    expect(room.activeMembers(chat())).toHaveLength(2);
    expect(room.activeMember(chat(), ref)?.through).toBe(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
    registry.dispose();
  }
});

it("consumes whole names and routes each mention only once", () => {
  const members = ["Review @Backend", "Backend", "Review"].map((handle) => ({
    environmentId,
    handle,
    id: ThreadId.make(handle),
  }));
  const mentions = (text: string) => room.mentionedMembers(members, text);
  expect(mentions("> @Backend\n`code @Review`\n~~~\n@Review\n~~~")).toEqual([]);
  expect(room.expandEveryone(members, "> @everyone")).toBe("> @everyone");
  expect(room.expandEveryone(members.slice(1), "@everyone!")).toBe("@Backend @Review!");
  expect(mentions("FYI a@Backend")).toEqual([]);
  expect(mentions("@Review @Backend please check @Review @Backend")).toEqual([members[0]]);
  expect(mentions("@Backend @Review!")).toEqual([members[1], members[2]]);
});

it("includes the full ended chat on each participant's next request, even for a silent member", async () => {
  vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
  await room.registerChat(group, threads);
  const participant = { environmentId, id: ThreadId.make("visitor"), title: "Guest" };
  const guest = { environmentId, threadId: participant.id };
  const membership = (sequence: number, remove = false) =>
    room.reconcileParticipants(group.id, {
      sequences: new Map([[environmentId, sequence]]),
      joined: remove ? [] : [participant],
      left: remove ? [room.activeMember(chat(), guest)!] : [],
    });
  await membership(3);
  await room.postMessage(group.id, "Start");
  await membership(4, true);
  await membership(3);
  expect(room.activeMember(chat(), guest)).toBeUndefined();
  await room.postMessage(group.id, "Finish");
  expect(await room.groupHistory(ref)).toEqual([]);
  vi.spyOn(entities, "readThreadShell").mockReturnValue(sessionShell("same-session"));
  const left = await room.groupHistory(guest);
  expect(left[0]?.messages.map((m) => m.text)).toEqual(["Start"]);
  await room.acknowledgeHistory(left, guest);
  expect(await room.groupHistory(guest)).toEqual([]);
  await membership(5);
  await room.endChat(group.id);
  expect((await room.groupHistory(guest))[0]?.messages.map((m) => m.text)).toEqual(["Finish"]);
  const history = await room.groupHistory(ref);
  const transcript = "Human: Start\n\nHuman: Finish";
  expect(room.withGroupHistory(history, "Continue")).toContain(transcript);
  await room.acknowledgeHistory(history, ref);
  expect(await room.groupHistory(ref)).toEqual([]);
  expect(room.withGroupHistory(await room.groupHistory(other), "Continue")).toContain(transcript);
});

it("routes identical thread IDs to their own servers with server-local uploads", async () => {
  vi.spyOn(entities, "readThreadShell").mockImplementation(
    (ref) =>
      threads.find((t) => t.environmentId === ref.environmentId && t.id === ref.threadId) ?? null,
  );
  const permission = vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);

  await room.registerChat(group, threads);
  await room.postMessage(group.id, "@Windows hello");
  const pending = () => chat().pending;
  const first = pending()[0]!;
  expect(room.hasGroupTurn(ref)).toBe(false);
  expect(room.hasGroupTurn(other)).toBe(true);
  const uploads = new Map(
    [environmentId, remote].map((id) => [id, [{ ...attachment, id: "upload-" + id }]]),
  );
  dispatch.mockClear();
  await room.postMessage(group.id, "@Mac @Windows review", { uploads });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]?.[0].environmentId).toBe(environmentId);
  await room.stopChat(group.id, { messageId: first.messageId });
  expect(dispatch).toHaveBeenCalledTimes(2);
  for (const [host, attachments] of uploads)
    expect(dispatch).toHaveBeenCalledWith({
      environmentId: host,
      input: expect.objectContaining({ threadId, attachments }),
    });
  expect(remove).not.toHaveBeenCalled();
  const mac = pending().find((p) => p.environmentId === environmentId)!;
  const windows = pending().filter((p) => p.environmentId === remote);
  await room.stopChat(group.id, { messageId: mac.messageId });
  expect(pending()).toEqual(windows);
  expect(remove.mock.calls).toEqual([[{ environmentId, input: { attachmentId: "upload-env" } }]]);
  expect(room.hasGroupTurn(ref)).toBe(false);
  expect(room.hasGroupTurn(other)).toBe(true);
  await room.stopChat(group.id);
  expect(remove).toHaveBeenLastCalledWith({
    environmentId: remote,
    input: { attachmentId: "upload-remote" },
  });
  permission.mockImplementation((host) => host !== remote);
  const failed = Promise.withResolvers<MessageId>();
  const unsubscribe = room.useChats.subscribe(() => {
    const retry = chat().failed?.[0];
    if (retry) failed.resolve(retry.messageId);
  });
  await room.postMessage(group.id, "@everyone reconnect", { uploads });
  const retryId = await failed.promise;
  unsubscribe();
  await room.postMessage(group.id, "Later note");
  permission.mockReturnValue(true);
  dispatch.mockClear();
  const resend = () => room.retryDelivery(group.id, retryId);
  await Promise.all([resend(), resend()]);
  expect(dispatch).toHaveBeenCalledTimes(1);
  const request = dispatch.mock.lastCall?.[0];
  expect(request).toMatchObject({
    environmentId: remote,
    input: { attachments: uploads.get(remote) },
  });
  expect(request.input.text).toContain("@Mac @Windows reconnect");
  expect(request.input.text).not.toContain("Later note");
  expect(remove).toHaveBeenCalledTimes(2);
});

it("sends only unseen context to a continuing session and restores the full transcript after handoff", async () => {
  const providerThreadId = ProviderThreadId.make("original");
  const read = vi.spyOn(entities, "readThreadShell");
  const messages = [
    { author: "", text: "Already seen" },
    { author: "Other", text: "New while working" },
    { author: "Writer", text: "Own answer", providerThreadId },
    { author: "", text: "Final note" },
  ].map((line, position) => ({ ...line, id: MessageId.make(line.text), position, createdAt: "" }));
  const member = { id: threadId, handle: "Writer", environmentId, providerThreadId, through: 1 };
  const roster = new Map([[threadKey(ref), member]]);
  const ended = { ...group, environmentId, ended: true, pending: [], messages, roster };
  room.useChats.setState([ended], true);
  read.mockReturnValue(sessionShell(providerThreadId));
  expect((await room.groupHistory(ref))[0]?.messages).toEqual([messages[1], messages[3]]);
  read.mockReturnValue(sessionShell("new"));
  expect((await room.groupHistory(ref))[0]?.messages).toEqual(messages);
});
