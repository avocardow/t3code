import { createFileRoute, Navigate } from "@tanstack/react-router";
import { GroupChatView } from "../components/GroupChatView";
import { useChats } from "../components/groupChat";

export const Route = createFileRoute("/_chat/group-chat/$chatId")({
  component: GroupChatRoute,
});

function GroupChatRoute() {
  const { chatId } = Route.useParams();
  const chat = useChats((chats) => chats.find((c) => c.id === chatId));
  return chat ? <GroupChatView chat={chat} /> : <Navigate to="/" replace />;
}
