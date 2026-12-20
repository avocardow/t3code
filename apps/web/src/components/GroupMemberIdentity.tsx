import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { MessagesSquareIcon } from "lucide-react";
import { useClientSettings } from "../hooks/useSettings";
import { useProject, useQuietThreadShellSelector } from "../state/entities";
import { useProjectIconFallbacks } from "../state/projects";
import { ProjectFavicon } from "./ProjectFavicon";

export function GroupMemberIdentity({
  threadRef,
  handle,
  compact = false,
}: {
  threadRef: ScopedThreadRef | null;
  handle: string;
  compact?: boolean;
}) {
  const title = useQuietThreadShellSelector(threadRef, (thread) => thread?.title.trim()) || handle;
  return (
    <>
      <GroupMemberIcon threadRef={threadRef} />
      <span
        className={compact ? "min-w-0 flex-1 truncate text-foreground" : "min-w-0 wrap-anywhere"}
        dir="auto"
      >
        {title}
        {title !== handle && <span className="font-normal text-muted-foreground"> @{handle}</span>}
      </span>
    </>
  );
}

export function GroupMemberIcon({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const projectId = useQuietThreadShellSelector(threadRef, (thread) => thread?.projectId);

  const project = useProject(
    threadRef && projectId ? { environmentId: threadRef.environmentId, projectId } : null,
  );
  const settings = useClientSettings(selectProjectGroupingSettings);
  const fallbacks = useProjectIconFallbacks(project, settings);
  return (
    <span aria-hidden className="shrink-0">
      {project ? (
        <ProjectFavicon project={project} fallbackProjects={fallbacks} className="size-4" />
      ) : (
        <MessagesSquareIcon className="size-4" />
      )}
    </span>
  );
}
