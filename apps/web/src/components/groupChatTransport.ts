import type {
  ThreadStructure,
  ThreadStructureTurnItem,
} from "@t3tools/client-runtime/state/models";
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
    commandId: CommandId.make(messageId),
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

// Live previews and final delivery must apply the same private-turn and provider checks.
export function selectGroupTurn<T extends ThreadStructureTurnItem>(
  projection:
    | (Pick<ThreadStructure, "runs" | "messages"> & { turnItems: readonly T[] })
    | undefined,
  threadId: ScopedThreadRef["threadId"],
  messageId: MessageId,
) {
  const run = projection?.runs.find(
    (r) => r.threadId === threadId && r.userMessageId === messageId,
  );
  if (!projection || !run) return null;
  const items = projection.turnItems.filter((i) => i.threadId === threadId && i.runId === run.id);
  const steered =
    items.some((i) => i.type === "user_message" && i.messageId !== messageId) ||
    projection.messages.some((m) => m.runId === run.id && m.role === "user" && m.id !== messageId);
  if (steered || !items.some((i) => i.type === "user_message" && i.messageId === messageId))
    return { run, steered, messages: projection.messages };
  const last = items.findLast((i) => i.providerThreadId === run.providerThreadId);
  const answer = items.findLast(
    (i) =>
      i.type === "assistant_message" &&
      i.providerThreadId === run.providerThreadId &&
      (i.phase === "final_answer" || i.phase === undefined) &&
      !i.delivery,
  );
  return {
    run,
    steered,
    messages: projection.messages,
    thinking: last?.type === "reasoning" && last.streaming,
    answer: answer?.type === "assistant_message" ? answer : undefined,
  };
}

async function loadTurn({ environmentId, threadId }: ScopedThreadRef, messageId: MessageId) {
  const result = await runAtomCommand(appAtomRegistry, projection, {
    environmentId,
    input: {
      threadId,
      fields: ["runs", "messages", "turnItems", "providerTurns"],
      acceptPrunedOffWindowMessages: true,
    },
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const turn = selectGroupTurn(result.value, threadId, messageId);
  if (!turn) return null;
  const usage = turn.answer?.providerTurnId
    ? result.value.providerTurns?.find((t) => t.id === turn.answer?.providerTurnId)?.tokenUsage
    : undefined;
  return {
    ...turn,
    ...(usage?.inputTokens !== undefined &&
      usage.outputTokens !== undefined && { tokens: usage.inputTokens + usage.outputTokens }),
  };
}

export async function readGroupTurn(
  ref: ScopedThreadRef,
  messageId: MessageId,
  confirmMissing = false,
): Promise<{
  status: "missing" | "pending" | "failed" | "done";
  text: string;
  tokens?: number;
  model?: string;
}> {
  const turn = await loadTurn(ref, messageId);
  const failed = { status: "failed", text: "" } as const;
  if (turn?.steered) return failed;
  // The initial shell notification can arrive before dispatch commits.
  if (!turn && confirmMissing) return { status: "missing", text: "" };
  if (!turn || pending.has(turn.run.status)) return { status: "pending", text: "" };
  const { run, answer, messages } = turn;
  if (run.status !== "completed") return failed;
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
  return text?.trim()
    ? {
        status: "done",
        text,
        ...(turn.tokens !== undefined && { tokens: turn.tokens }),
        model: run.modelSelection?.model,
      }
    : failed;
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

export async function matchesGroupRun(ref: ScopedThreadRef, runId: string, ids: Set<string>) {
  const result = await runAtomCommand(appAtomRegistry, projection, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, fields: ["runs"] },
  });
  return (
    result._tag === "Success" &&
    result.value.runs.some((r) => r.id === runId && ids.has(r.userMessageId))
  );
}
