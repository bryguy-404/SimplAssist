import { NextRequest } from "next/server";
import { deleteConversations } from "@/lib/conversations/delete.server";

export async function DELETE(_request: NextRequest, props: { params: Promise<{ id: string }> }) {
  // The route does no awaited work of its own: the helper checks access first
  // and only then resolves the id from the route's params.
  return deleteConversations(props.params.then((params) => [params.id]));
}
