import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import {
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { useComposerDraftStore } from "../composerDraftStore";
import { activeChat } from "./groupChat";

export function mentionParticipant(id: string, name: string) {
  const chat = activeChat(id);
  const member = chat?.members.find((m) => m.handle === name);
  if (!chat || !member) return;
  const ref = scopeThreadRef(member.environmentId, member.id);
  useComposerDraftStore
    .getState()
    .addThreadContexts(scopeThreadRef(chat.environmentId, ThreadId.make(id)), [
      {
        ...threadContextRecord(ref, name),
        contextId: toKindScopedComposerContextId("thread", scopedThreadKey(ref)),
      },
    ]);
  document.querySelector<HTMLElement>('main [data-testid="composer-editor"]')?.focus();
}
