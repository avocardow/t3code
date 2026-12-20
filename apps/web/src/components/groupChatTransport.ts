import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ORCHESTRATION_V2_WS_METHODS,
  CommandId,
  type ChatAttachment,
  type MessageId,
  type OrchestrationV2Command,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";

async function dispatch({ environmentId }: ScopedThreadRef, input: OrchestrationV2Command) {
  const result = await runAtomCommand(
    appAtomRegistry,
    orchestrationEnvironment.v2.dispatchCommand,
    { environmentId, input },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
}

export async function sendGroupTurn(
  ref: ScopedThreadRef,
  text: string,
  messageId: MessageId,
  attachments: readonly ChatAttachment[] = [],
) {
  await dispatch(ref, {
    type: "message.dispatch",
    commandId: CommandId.make(randomUUID()),
    threadId: ref.threadId,
    messageId,
    text,
    attachments,
    createdBy: "user",
    creationSource: "web",
    explicitQueue: true,
    dispatchMode: { type: "queue_after_active" },
  });
}

const projection = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "group-chat:read-turn",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

// A group can be opened before any of its individual timelines have been loaded.
export async function readGroupContext({ environmentId, threadId }: ScopedThreadRef) {
  const result = await runAtomCommand(appAtomRegistry, projection, {
    environmentId,
    input: {
      threadId,
      fields: ["providerThreads", "providerTurns", "runs", "attempts"],
      acceptPrunedOffWindowMessages: true,
    },
  });
  if (result._tag === "Failure") return null;
  const snapshot = result.value;
  const active = snapshot.providerThreads.find(
    (t) => t.id === snapshot.thread.activeProviderThreadId,
  );
  if (!active) return null;
  return deriveLatestContextWindowSnapshot(
    [],
    latestProviderTurnTokenUsage(keptProviderTurns(snapshot), snapshot, active),
    active,
  );
}

async function loadTurn({ environmentId, threadId }: ScopedThreadRef, messageId: MessageId) {
  const result = await runAtomCommand(appAtomRegistry, projection, {
    environmentId,
    input: {
      threadId,
      fields: ["runs", "messages", "turnItems"],
      acceptPrunedOffWindowMessages: true,
    },
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const { runs, turnItems, messages } = result.value;
  const run = runs.find((r) => r.threadId === threadId && r.userMessageId === messageId);
  if (!run) return null;
  const items = turnItems.filter((i) => i.threadId === threadId && i.runId === run.id);
  const steered =
    items.some((i) => i.type === "user_message" && i.messageId !== messageId) ||
    messages.some((m) => m.runId === run.id && m.role === "user" && m.id !== messageId);
  return { run, items, messages, steered };
}

export async function readGroupTurn(
  ref: ScopedThreadRef,
  messageId: MessageId,
): Promise<{ status: "pending" | "failed" | "done"; text: string; model?: string }> {
  const turn = await loadTurn(ref, messageId);
  const failed = { status: "failed", text: "" } as const;
  if (turn?.steered) return failed;
  // The initial shell notification can arrive before dispatch commits.
  if (!turn || pending.has(turn.run.status)) return { status: "pending", text: "" };
  const { run, items, messages } = turn;
  if (
    run.status !== "completed" ||
    !items.some((i) => i.type === "user_message" && i.messageId === messageId)
  )
    return failed;
  const answer = items.findLast(
    (i) =>
      i.type === "assistant_message" &&
      i.providerThreadId === run.providerThreadId &&
      (i.phase === "final_answer" || i.phase === undefined) &&
      !i.delivery,
  );
  if (answer?.type !== "assistant_message" || answer.streaming || answer.status !== "completed")
    return failed;
  const text = answer.textOmitted
    ? messages.find(
        (m) =>
          m.threadId === ref.threadId &&
          m.runId === run.id &&
          m.id === answer.messageId &&
          m.role === "assistant" &&
          !m.streaming,
      )?.text
    : answer.text;
  return text?.trim() ? { status: "done", text, model: run.modelSelection?.model } : failed;
}

const pending = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export async function cancelGroupTurn(ref: ScopedThreadRef, messageId: MessageId) {
  const turn = await loadTurn(ref, messageId);
  if (!turn || turn.steered || !pending.has(turn.run.status)) return;
  await dispatch(ref, {
    type: turn.run.status === "queued" ? "queued-run.cancel" : "run.interrupt",
    commandId: CommandId.make(randomUUID()),
    threadId: ref.threadId,
    runId: turn.run.id,
  });
}
