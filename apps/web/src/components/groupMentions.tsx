import {
  formatComposerContextReference,
  markdownLinkExclusionRanges,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import type { ChatMarkdownContextReference } from "./ChatMarkdown";

import { ThreadContextChip } from "./ThreadContextChip";
import { groupMentions, type Member } from "./groupChat";

export function groupMentionMarkdown(members: readonly Member[]) {
  return (source: string) => {
    const ranges = groupMentions(members, source);
    if (!ranges.length) return null;
    const excluded = markdownLinkExclusionRanges(source);
    const records = new Map<string, Member>();
    let text = "",
      cursor = 0;
    for (const { start, end, member } of ranges) {
      if (excluded.some((r) => r.start <= start && start < r.end)) continue;
      const contextId = toComposerContextId("group-" + start);
      records.set(contextId, member);
      text +=
        source.slice(cursor, start) +
        formatComposerContextReference({ kind: "thread", contextId, label: member.handle });
      cursor = end;
    }
    return {
      text: text + source.slice(cursor),
      renderContextReference: (ref: ChatMarkdownContextReference) => {
        const m = records.get(ref.contextId);
        return m ? (
          <ThreadContextChip
            record={{ environmentId: m.environmentId, threadId: m.id, title: m.handle }}
            copyMarkdown={"@" + m.handle}
          />
        ) : (
          ref.label
        );
      },
    };
  };
}
