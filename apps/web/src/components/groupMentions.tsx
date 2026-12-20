import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ReactRenderer } from "@tiptap/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatComposerContextReference,
  markdownLinkExclusionRanges,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import type { ChatMarkdownContextReference } from "./ChatMarkdown";
import { GroupMemberIcon } from "./GroupMemberIdentity";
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

// Keep the editor value and caret offsets literal so dictation, paste and dispatch see the same @name.
export function groupMentionExtension(members: readonly Member[]) {
  return Extension.create({
    name: "groupMentions",
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [
        new Plugin({
          props: {
            decorations({ doc }) {
              const decorations: Decoration[] = [];
              doc.descendants((node, pos) => {
                if (!node.isText || !node.text) return;
                for (const { start, end, member } of groupMentions(members, node.text)) {
                  const from = pos + start;
                  let icon: ReactRenderer | undefined;
                  decorations.push(
                    Decoration.widget(
                      from,
                      () => {
                        icon = new ReactRenderer(GroupMemberIcon, {
                          editor,
                          as: "span",
                          className: "inline-flex align-middle me-[0.2em]",
                          props: { threadRef: scopeThreadRef(member.environmentId, member.id) },
                        });
                        return icon.element;
                      },
                      { key: member.handle, side: -1, destroy: () => icon?.destroy() },
                    ),
                    Decoration.inline(from, from + 1, { class: "text-[0px]" }),
                    Decoration.inline(from + 1, pos + end, {
                      class: "font-medium text-(--context-chip-thread)",
                    }),
                  );
                }
              });
              return DecorationSet.create(doc, decorations);
            },
          },
        }),
      ];
    },
  });
}
