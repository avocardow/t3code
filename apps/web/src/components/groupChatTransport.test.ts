import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { sendGroupTurn, cancelGroupTurn, readGroupTurn } from "./groupChatTransport";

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

it("queues a separate turn even when the thread is busy", async () => {
  await sendGroupTurn(ref, "question", messageId);
  expect(dispatch).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({
      type: "message.dispatch",
      threadId,
      messageId,
      text: "question",
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
    }),
  });
});

const run = {
  threadId,
  id: "group-run",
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
    turnItems: [
      prompt,
      answer,
      { ...answer, phase: "commentary", text: "progress" },
      { ...answer, providerThreadId: "child", text: "child reply" },
      { ...answer, runId: "other", text: "private" },
    ],
  });
  expect(await readGroupTurn(ref, messageId)).toEqual({ status: "done", text: "answer" });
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
it("waits when the first shell read races ahead of dispatch", async () => {
  snapshot.mockReturnValueOnce({ runs: [], messages: [], turnItems: [] });
  expect(await readGroupTurn(ref, messageId)).toEqual({ status: "pending", text: "" });
});
