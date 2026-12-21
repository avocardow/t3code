import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type ScopedThreadRef, type ThreadContextRecord } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { composerTargetKey, useComposerDraftStore } from "../composerDraftStore";
import type { ComposerHandleRef } from "../composerHandleContext";
import type { ChatMarkdownContextReference } from "./ChatMarkdown";
import { ThreadContextChip } from "./ThreadContextChip";
import { activeChat, activeMember, groupMentions, memberRef, type Member } from "./groupChat";
import type { ComposerTrigger } from "../composer-logic";
import type { GroupComposerInput } from "./GroupChatView";
import type { ChatComposerProps } from "./chat/ChatComposer";
import type { ComposerCommandItem } from "./chat/ComposerCommandMenu";

export type GroupChatMenu = {
  name: string;
  participants: Extract<ComposerCommandItem, { type: "thread" }>[];
};
export type GroupComposerProps = GroupComposerInput &
  Partial<Record<Exclude<keyof ChatComposerProps, keyof GroupComposerInput>, never>>;

export function groupMenuItems(
  { participants, name }: GroupChatMenu,
  trigger: ComposerTrigger,
  items: readonly ComposerCommandItem[],
) {
  const keys = new Set(participants.map((p) => scopedThreadKey(p.thread)));
  const others = items.filter(
    (item) =>
      item.type !== "model" &&
      item.type !== "slash-command" &&
      (item.type !== "thread" || !keys.has(scopedThreadKey(item.thread))),
  );
  if (trigger.kind !== "path") return others;
  const query = trigger.query.toLowerCase();
  const matches = participants.filter((p) => p.label.toLowerCase().includes(query));
  const first = participants[0];
  if (first && "everyone".startsWith(query) && !participants.some((p) => p.label === "everyone"))
    matches.push({ ...first, id: "group-all-participants", label: "@everyone", description: name });
  return [...matches, ...others];
}

export function groupThreadRecord(record: ThreadContextRecord) {
  return { ...record, contextId: toKindScopedComposerContextId("thread", scopedThreadKey(record)) };
}

export function mentionParticipant(
  composer: ComposerHandleRef | null,
  id: string,
  ref: ScopedThreadRef | null,
) {
  const chat = activeChat(id);
  const member = chat && ref && activeMember(chat, ref);
  if (!member) return;
  const target = scopeThreadRef(chat.environmentId, ThreadId.make(id));
  if (composer?.current?.getAttachmentTargetKey() !== composerTargetKey(target)) return;
  const record = groupThreadRecord(threadContextRecord(ref, member.handle));
  useComposerDraftStore.getState().addThreadContexts(target, [record]);
  composer.current.focusAtEnd();
}

export function groupMentionMarkdown(members: Iterable<Member>) {
  const chips = new Map<string, React.ReactNode>();
  const links = Array.from(members, (member) => {
    const label = member.handle;
    const record = groupThreadRecord(threadContextRecord(memberRef(member), label));
    chips.set(record.contextId, <ThreadContextChip record={record} copyMarkdown={"@" + label} />);
    return { handle: label, link: formatComposerContextReference(record) };
  });
  const rewrite = groupMentions(links);
  const renderContextReference = (ref: ChatMarkdownContextReference) =>
    ref.kind === "thread" ? (chips.get(ref.contextId) ?? ref.label) : ref.label;
  return (source: string) => {
    const text = rewrite(source, (m) => m.link);
    return text === source ? null : { text, renderContextReference };
  };
}
