import { Atom } from "effect/reactivity";
import { pick } from "effect/Struct";
import { environmentThreadDetails as details } from "../state/threads";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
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
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";

export type TurnRef = ScopedThreadRef & { messageId: MessageId };

async function dispatch({ environmentId }: ScopedThreadRef, input: OrchestrationV2Command) {
  const command = orchestrationEnvironment.v2.dispatchCommand;
  const result = await runAtomCommand(appAtomRegistry, command, { environmentId, input });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
}

export function sendGroupTurn(
  ref: TurnRef & { attachments?: readonly ChatAttachment[] | undefined },
  text: string,
) {
  const { messageId, attachments = [] } = ref;
  return dispatch(ref, {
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
  const fields = ["providerThreads", "providerTurns", "runs", "attempts"] as const;
  return groupContext(await readProjection(ref, fields));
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
function selectGroupTurn(snapshot: OrchestrationV2ThreadProjection, ref: TurnRef) {
  const { threadId, messageId } = ref;
  const { runs, messages, turnItems, providerTurns } = snapshot;
  const run = runs.find((r) => r.threadId === threadId && r.userMessageId === messageId);
  if (!run) return null;
  const steered = messages.some(
    (m) => m.runId === run.id && m.role === "user" && m.id !== messageId,
  );
  const state = { run, steered, thinking: false, itemId: undefined, reply: undefined };
  if (steered) return state;
  let prompted = false;
  let thinking = false;
  let answer: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }> | undefined;
  for (const item of turnItems) {
    if (item.threadId !== threadId || item.runId !== run.id) continue;
    if (item.type === "user_message") {
      if (item.messageId !== messageId) return { ...state, steered: true };
      prompted = true;
    }
    if (item.providerThreadId !== run.providerThreadId) continue;
    thinking = item.type === "reasoning" && item.streaming;
    if (
      item.type === "assistant_message" &&
      !item.delivery &&
      (item.phase === "final_answer" || item.phase === undefined)
    )
      answer = item;
  }
  if (!prompted) return state;
  const live = { ...state, thinking, itemId: answer?.id };
  if (run.status !== "completed" || !answer || answer.streaming || answer.status !== "completed")
    return live;
  let text = answer.text;
  if (answer.textOmitted) {
    const message = messages.find(
      (m) => m.id === answer.messageId && m.threadId === threadId && m.runId === run.id,
    );
    if (!message || message.role !== "assistant" || message.streaming) return live;
    text = message.text;
  }
  if (!text?.trim()) return live;
  const usage = providerTurns?.find((t) => t.id === answer.providerTurnId)?.tokenUsage;
  const { inputTokens: input, outputTokens: output } = usage ?? {};
  const reply = {
    status: "done" as const,
    runId: run.id,
    providerThreadId: run.providerThreadId,
    text,
    model: run.modelSelection?.model,
    tokens: input !== undefined && output !== undefined ? input + output : undefined,
  };
  return { ...live, reply };
}

// Track structural changes once per request. Only the timeline subscribes to the growing text.
const liveTurn = Atom.family((ref: TurnRef) =>
  Atom.make((get) => {
    get(details.quietThreadAtom(ref));
    const thread = get.once(details.threadAtom(ref));
    return thread && selectGroupTurn(thread.projection, ref);
  }).pipe(Atom.setIdleTTL(0)),
);

export const groupTurnAtom = (ref: TurnRef) =>
  liveTurn(pick(ref, ["environmentId", "threadId", "messageId"]));

// Reading a cold detail would open a subscription for every background chat.
function loadedTurn(ref: TurnRef) {
  const atom = groupTurnAtom(ref);
  if (!appAtomRegistry.getNodes().has(atom)) return;
  const { status, history } = appAtomRegistry.get(details.stateAtom(ref));
  if (status === "live" && !history.gaps?.length) return appAtomRegistry.get(atom);
}

export async function readGroupTurn(ref: TurnRef, confirmMissing = false) {
  const cached = loadedTurn(ref);
  if (cached?.reply) return cached.reply;
  const fields = ["runs", "messages", "turnItems", "providerTurns"] as const;
  const turn = selectGroupTurn(await readProjection(ref, fields), ref);
  if (turn?.reply) return turn.reply;
  // The initial shell notification can arrive before dispatch commits.
  if (!turn && confirmMissing) return { status: "missing" as const, text: "" };
  if (!turn || (!turn.steered && pending.has(turn.run.status)))
    return { status: "pending" as const, text: "" };
  return { status: "failed" as const, text: "" };
}

const pending = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export async function cancelGroupTurn(ref: TurnRef) {
  const snapshot = await readProjection(ref, ["runs", "messages", "turnItems"]);
  const turn = selectGroupTurn(snapshot, ref);
  if (!turn || turn.steered || !pending.has(turn.run.status)) return;
  await dispatch(ref, {
    type: turn.run.status === "queued" ? "queued-run.cancel" : "run.interrupt",
    commandId: CommandId.make(randomUUID()),
    threadId: ref.threadId,
    runId: turn.run.id,
  });
}

export async function matchesGroupRun(ref: TurnRef, runId: string) {
  if (loadedTurn(ref)?.run.id === runId) return true;
  const { runs } = await readProjection(ref, ["runs"]);
  return runs.some((r) => r.id === runId && r.userMessageId === ref.messageId);
}
