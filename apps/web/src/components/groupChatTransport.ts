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
  type OrchestrationV2GetThreadProjectionInput,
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

async function readProjection(
  { environmentId, threadId }: ScopedThreadRef,
  fields: NonNullable<OrchestrationV2GetThreadProjectionInput["fields"]>,
) {
  const result = await runAtomCommand(appAtomRegistry, projection, {
    environmentId,
    input: { threadId, fields, acceptPrunedOffWindowMessages: true },
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

// A group can be opened before any of its individual timelines have been loaded.
export async function readGroupContext(ref: ScopedThreadRef) {
  const snapshot = await readProjection(ref, [
    "providerThreads",
    "providerTurns",
    "runs",
    "attempts",
  ]);
  return groupContext(snapshot);
}

export function groupContext(
  snapshot: ThreadStructure,
  items: Parameters<typeof deriveLatestContextWindowSnapshot>[0] = [],
) {
  const active = snapshot.providerThreads.find(
    (t) => t.id === snapshot.thread.activeProviderThreadId,
  );
  if (!active) return null;
  return deriveLatestContextWindowSnapshot(
    items,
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

export async function readGroupTurn(
  ref: ScopedThreadRef,
  messageId: MessageId,
  confirmMissing = false,
) {
  const snapshot = await readProjection(ref, ["runs", "messages", "turnItems", "providerTurns"]);
  const turn = selectGroupTurn(snapshot, ref.threadId, messageId);
  const failed = { status: "failed", text: "" } as const;
  if (turn?.steered) return failed;
  // The initial shell notification can arrive before dispatch commits.
  if (!turn && confirmMissing) return { status: "missing" as const, text: "" };
  if (!turn || pending.has(turn.run.status)) return { status: "pending" as const, text: "" };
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
  if (!text?.trim()) return failed;
  const usage = snapshot.providerTurns?.find((t) => t.id === answer.providerTurnId)?.tokenUsage;
  return {
    status: "done" as const,
    runId: run.id,
    providerThreadId: run.providerThreadId,
    text,
    model: run.modelSelection?.model,
    tokens:
      usage?.inputTokens !== undefined && usage.outputTokens !== undefined
        ? usage.inputTokens + usage.outputTokens
        : undefined,
  };
}

const pending = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export async function cancelGroupTurn(ref: ScopedThreadRef, messageId: MessageId) {
  const snapshot = await readProjection(ref, ["runs", "messages", "turnItems"]);
  const turn = selectGroupTurn(snapshot, ref.threadId, messageId);
  if (!turn || turn.steered || !pending.has(turn.run.status)) return;
  await dispatch(ref, {
    type: turn.run.status === "queued" ? "queued-run.cancel" : "run.interrupt",
    commandId: CommandId.make(randomUUID()),
    threadId: ref.threadId,
    runId: turn.run.id,
  });
}

export async function matchesGroupRun(ref: ScopedThreadRef, runId: string, ids: Set<string>) {
  const { runs } = await readProjection(ref, ["runs"]);
  return runs.some((r) => r.id === runId && ids.has(r.userMessageId));
}
