import type { MessageId, ScopedThreadRef } from "@t3tools/contracts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { SquareIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useConnectedEnvironmentIds } from "../state/environments";
import { useQuietThreadProjection, useQuietThreadShell } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { stopChat } from "./groupChat";
import { threadRelationshipStatusLabel } from "./chat/ThreadRelationshipIcon";
import { selectGroupTurn } from "./groupChatTransport";
import { Button } from "./ui/button";

export type LiveReply = {
  activity: ReactNode;
  itemId: string | undefined;
  model: string | undefined;
};
export function GroupTurnActivity({
  chatId,
  turn,
  children,
}: {
  chatId: string;
  turn: ScopedThreadRef & { messageId: MessageId; name: string };
  children?: (reply: LiveReply) => ReactNode;
}) {
  const { messageId, name } = turn;
  const gt = useGT();
  const m = useMessages();
  const connected = useConnectedEnvironmentIds().includes(turn.environmentId);
  const allowed = useEnvironmentScope(turn.environmentId, AuthOrchestrationOperateScope);
  const shell = useQuietThreadShell(turn);
  const stream = useEnvironmentSettings(
    turn.environmentId,
    (settings) =>
      resolveProjectSettings(settings, shell?.projectId ?? null).settings.responseStreamingMode ===
      "paragraph",
  );
  const projection = useQuietThreadProjection(turn)?.projection;
  const { run, answer, thinking, steered } =
    selectGroupTurn(projection, turn.threadId, messageId) ?? {};
  const active = run && run.status !== "queued" && shell?.runtime?.activeRunId === run.id;
  const approval = active && shell.hasPendingApprovals;
  const input = active && shell.hasPendingUserInput;
  const label = !connected
    ? m(msg("Offline"))
    : approval
      ? m(msg("Pending Approval"))
      : input
        ? m(msg("Awaiting Input"))
        : thinking
          ? gt`Thinking`
          : run?.status === "running"
            ? m(msg("Working"))
            : threadRelationshipStatusLabel(run?.status ?? "queued", m);
  const activity = (
    <span className="ms-auto inline-flex shrink-0 items-center gap-1.5 text-xs font-normal">
      <span
        className={
          !connected || approval || input ? "text-warning-foreground" : "text-muted-foreground"
        }
      >
        {label}
      </span>
      {allowed && connected && !steered && (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Stop ${{ name }}`}
          onClick={() => stopChat(chatId, { messageId })}
        >
          <SquareIcon className="size-3 fill-current text-destructive" />
        </Button>
      )}
    </span>
  );
  return children
    ? children({
        activity,
        itemId: stream ? answer?.id : undefined,
        model: run?.modelSelection?.model,
      })
    : activity;
}
