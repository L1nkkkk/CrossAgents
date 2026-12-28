export type ChatTime = { id: string; created_at: string; last_chat_at?: string };

// Older Hubs omit the timestamp. Never move a session back on a delayed event.
export function newerChat(a?: string, b?: string) {
  return b && (!a || Date.parse(b) > Date.parse(a)) ? b : a;
}

export function chatAt(a: ChatTime) {
  return a.last_chat_at || a.created_at;
}

export function recentChatsFirst(a: ChatTime, b: ChatTime) {
  return Date.parse(chatAt(b)) - Date.parse(chatAt(a))
    || chatAt(b).localeCompare(chatAt(a)) || a.id.localeCompare(b.id);
}

export function humanInput(event: {type: string; data?: unknown}) {
  if (event.type !== "agent.input") return undefined;
  const data = event.data as {id?: string; from?: {kind?: string}} | undefined;
  return data && (!data.from || data.from.kind === "human") ? data.id : undefined;
}
