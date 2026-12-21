import { createFileRoute, Navigate } from "@tanstack/react-router";
import { GroupChatView } from "../components/GroupChatView";
import { useChats, loadChat, retainChat } from "../components/groupChatStorage";

export const Route = createFileRoute("/_chat/group-chat/$chatId")({
  beforeLoad: async ({ params, preload }) => {
    if (!preload) await loadChat(params.chatId, true);
  },
  onEnter: ({ params }) => retainChat(params.chatId),
  onStay: ({ params }) => retainChat(params.chatId),
  onLeave: () => retainChat(),
  component: GroupChatRoute,
});

function GroupChatRoute() {
  const { chatId } = Route.useParams();
  const chat = useChats((chats) => chats.find((c) => c.id === chatId));
  return chat?.messages ? <GroupChatView chat={chat} /> : <Navigate to="/" replace />;
}
