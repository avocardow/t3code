import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { SquareIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useEnvironmentConnected } from "../state/environments";
import { useAtomValue } from "@effect/atom-react";
import { useQuietThreadShell } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { stopChat, type GroupTurn } from "./groupChat";
import { threadRelationshipStatusLabel } from "./chat/ThreadRelationshipIcon";
import { groupTurnAtom } from "./groupChatTransport";
import { Button } from "./ui/button";

export type LiveReply = {
  activity: ReactNode;
  itemId: string | undefined;
  model: string | undefined;
};
export function GroupTurnActivity(props: {
  chatId: string;
  turn: GroupTurn;
  children?: (reply: LiveReply) => ReactNode;
}) {
  const { chatId, turn, children } = props;
  const { messageId, name } = turn;
  const gt = useGT();
  const m = useMessages();
  const connected = useEnvironmentConnected(turn.environmentId);
  const allowed = useEnvironmentScope(turn.environmentId, AuthOrchestrationOperateScope);
  const shell = useQuietThreadShell(turn);
  const stream = useEnvironmentSettings(
    turn.environmentId,
    (settings) =>
      resolveProjectSettings(settings, shell?.projectId ?? null).settings.responseStreamingMode ===
      "paragraph",
  );
  const { run, itemId, thinking, steered } = useAtomValue(groupTurnAtom(turn)) ?? {};
  const active = run && run.status !== "queued" && shell?.runtime?.activeRunId === run.id;
  const warning = !connected
    ? m(msg("Offline"))
    : active && shell.hasPendingApprovals
      ? m(msg("Pending Approval"))
      : active && shell.hasPendingUserInput
        ? m(msg("Awaiting Input"))
        : null;
  const label =
    warning ??
    (thinking ? gt`Thinking` : threadRelationshipStatusLabel(run?.status ?? "queued", m));
  const activity = (
    <span className="ms-auto inline-flex shrink-0 items-center gap-1.5 text-xs font-normal">
      <span className={warning ? "text-warning-foreground" : "text-muted-foreground"}>{label}</span>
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
        itemId: stream ? itemId : undefined,
        model: run?.modelSelection?.model,
      })
    : activity;
}
