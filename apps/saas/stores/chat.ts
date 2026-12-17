import { generateId, UIMessage } from "ai";
import { atom, computed, map } from "nanostores";
import * as workbenchStore from "./workbench";

export const chatId = atom<string>(generateId());

// The currently active chat ID in the UI
export const activeChatId = atom<string | undefined>(undefined);

// Store for chat data
export interface ChatData {
  title?: string;
  messages: UIMessage[];
  isLoaded?: boolean;
}

// Map of chat ID to chat data
export const chats = map<Record<string, ChatData>>({});

// Computed store for the active chat
export const activeChatTitle = computed([chats, activeChatId], (chatsMap, id) => {
  if (!id) return undefined;
  return chatsMap[id]?.title;
});

// Set the active chat and update the chatId
export function setActiveChat(id: string) {
  activeChatId.set(id);
  chatId.set(id);

  // Initialize chat data if it doesn't exist
  if (!chats.get()[id]) {
    chats.setKey(id, { messages: [] });
  }
}

// Load chat data by ID
export async function loadChat(id: string) {
  // Set the active chat ID
  setActiveChat(id);

  try {
    const password = workbenchStore.password.get();
    const url = password ? `/api/chat?id=${id}&password=${password}` : `/api/chat?id=${id}`;
    const response = await fetch(url);
    if (response.ok) {
      const chatData = await response.json();
      console.log("Chat loaded:", chatData);

      // Update chat store with loaded data
      updateChatData(id, chatData);

      // Set workspace title if available
      if (chatData.workspace?.title) {
        workbenchStore.title.set(chatData.workspace.title);
      }

      if (!workbenchStore.isShared.get()) {
        window.history.pushState({}, "", `/p/${workbenchStore.workspaceId.get()}-${id}`);
      }

      return chatData;
    } else {
      const id = generateId();
      setActiveChat(id);
    }
  } catch (error) {
    console.error("Error loading chat:", error);
    return null;
  }
}

// Update chat with loaded data
export function updateChatData(id: string, data: { chat: any; messages: any[] }) {
  const existingChat = chats.get()[id] || { messages: [] };

  // Convert DB messages to AI SDK message format
  const messages: UIMessage[] = data.messages.map((dbMsg) => ({
    id: dbMsg.id,
    role: dbMsg.role as any,
    parts: dbMsg.parts || [{ type: "text" as const, text: dbMsg.content }],
    createdAt: dbMsg.createdAt,
  }));

  chats.setKey(id, {
    title: data.chat.title,
    messages,
    isLoaded: true,
  });
}

// Get messages for the active chat
export function getActiveMessages(): UIMessage[] {
  const id = activeChatId.get();
  if (!id) return [];

  const chatData = chats.get()[id];
  return chatData?.messages || [];
}

// Set title for the active chat
export function setActiveChatTitle(title: string) {
  const id = activeChatId.get();
  if (!id) return;

  const chatData = chats.get()[id];
  if (chatData) {
    chats.setKey(id, {
      ...chatData,
      title,
    });
  }
}
