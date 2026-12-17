import { atom, computed } from "nanostores";
import { toast } from "sonner";
import * as workbenchStore from "@/stores/workbench";

export type Workspace = {
  id: string;
  title?: string | null;
  /** If this is a project workspace */
  projectId?: string | null;
  archived?: boolean;
  createdAt: Date;
  updatedAt: Date;
  chats: {
    id: string;
    chatId: string;
    title?: string | null;
    createdAt: Date;
    updatedAt: Date;
  }[];
  repository_url?: string | null;
};

export type WorkspaceChat = {
  id: string;
  chatId: string;
  title?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// Store for all workspaces
export const workspaces = atom<Workspace[]>([]);
export const workspacesLoaded = atom<boolean>(false);
export const isLoading = atom<boolean>(false);
// NB: workbench store keeps also all the info regarding current workspace
export const currentWorkspaceId = atom<string | null>(null);

// Store for workspace chats
export const workspaceChats = atom<WorkspaceChat[]>([]);
export const workspaceChatsLoading = atom<boolean>(false);

export const currentWorkspace = computed(currentWorkspaceId, (id) => {
  return workspaces.get().find((w) => w.id === id);
});

export const hasGitRepo = computed([workspaces, currentWorkspaceId], (currentWorkspaces, currentWorkspaceId) => {
  const workspace = currentWorkspaces.find((w) => w.id === currentWorkspaceId);
  return !!(workspace && typeof workspace.repository_url === "string" && workspace.repository_url.trim().length > 0);
});

// NB: when connecting to a Sandbox we also receive the workspace info and setCurrentWorkspace lazly adds it to the list

const isFetchingWorkspaces = atom<boolean>(false);
/**
 * Fetch all workspaces for the current user
 */
export async function fetchWorkspaces() {
  if (isFetchingWorkspaces.get()) {
    return;
  }
  isFetchingWorkspaces.set(true);

  isLoading.set(true);

  try {
    const response = await fetch("/api/workspaces");

    if (!response.ok) {
      throw new Error("Failed to fetch workspaces");
    }

    const data = await response.json();
    workspaces.set(data.workspaces);
    // TODO: we should probably move this to another store and another api route:
    workbenchStore.isPlanLimitReached.set(data.isPlanLimitReached);
    workbenchStore.plan.set(data.plan);
    workbenchStore.isTrialing.set(data.isTrialing);
    workspacesLoaded.set(true);
    return data.workspaces;
  } catch (error) {
    console.error("Failed to fetch workspaces:", error);
    toast.error("Failed to fetch workspaces");
    return [];
  } finally {
    isLoading.set(false);
  }
}

export function setCurrentWorkspace(workspace: Workspace) {
  addWorkspace(workspace);
  currentWorkspaceId.set(workspace.id);
}

/**
 * Add a new workspace to the store
 */
export function addWorkspace(workspace: Workspace) {
  const currentWorkspaces = workspaces.get();
  // Check if workspace already exists
  if (!currentWorkspaces.find((w) => w.id === workspace.id)) {
    workspaces.set([workspace, ...currentWorkspaces]);
  }
}

/**
 * Update a workspace in the store
 */
export async function updateWorkspace(id: string, updates: Partial<Workspace>) {
  const currentWorkspaces = workspaces.get();
  const updatedWorkspaces = currentWorkspaces.map((workspace) => (workspace.id === id ? { ...workspace, ...updates } : workspace));
  workspaces.set(updatedWorkspaces);

  try {
    const response = await fetch("/api/project/workspace", {
      method: "PUT",
      body: JSON.stringify({
        workspaceId: id,
        title: updates.title,
        repositoryUrl: updates.repository_url,
      }),
    });

    if (!response.ok) {
      throw new Error("Failed to fetch workspaces");
    }

    return true;
  } catch (e) {
    console.log(e);
  }

  return false;
}

/**
 * Add a chat to a workspace
 */
export function addChatToWorkspace(workspaceId: string, chat: Workspace["chats"][0]) {
  const currentWorkspaces = workspaces.get();
  const updatedWorkspaces = currentWorkspaces.map((workspace) => {
    if (workspace.id === workspaceId) {
      // Check if chat already exists
      if (!workspace.chats.find((c) => c.id === chat.id)) {
        return {
          ...workspace,
          chats: [chat, ...workspace.chats],
        };
      }
    }
    return workspace;
  });
  workspaces.set(updatedWorkspaces);
}

/**
 * Fetch chats for a specific workspace
 */
export async function fetchWorkspaceChats(workspaceId: string) {
  if (workspaceChatsLoading.get()) {
    return;
  }

  workspaceChatsLoading.set(true);

  try {
    const response = await fetch(`/api/workspaces/chats?workspaceId=${workspaceId}`);

    if (!response.ok) {
      throw new Error("Failed to fetch workspace chats");
    }

    const data = await response.json();
    workspaceChats.set(data.chats);
    return data.chats;
  } catch (error) {
    console.error("Failed to fetch workspace chats:", error);
    toast.error("Failed to fetch workspace chats");
    return [];
  } finally {
    workspaceChatsLoading.set(false);
  }
}
