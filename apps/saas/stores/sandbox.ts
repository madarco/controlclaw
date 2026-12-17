import { SandboxClient } from "@codesandbox/sdk";
import { connectToSandbox } from "@codesandbox/sdk/browser";
import { atom } from "nanostores";
import { toast } from "sonner";
import * as workbenchStore from "./workbench";
import * as workspacesStore from "./workspaces";
import * as chatStore from "./chat";

export const sandbox = atom<SandboxClient | undefined>(undefined);
export const isStarted = atom<string | undefined>(undefined);

export const sandboxId = atom<string | undefined>(undefined);

async function fetchSessionInfo(workspaceId?: string, snapshotId?: string) {
  const endpoint = snapshotId ? "/api/sandbox/snapshot" : "/api/sandbox/connect";
  const method = snapshotId ? "PUT" : "POST";

  // Extract password from URL if in shared mode
  const password = workbenchStore.password.get();

  console.log("Fetching session info", { password, workspaceId, snapshotId });
  const body = snapshotId ? { workspaceId, sandboxId: snapshotId } : { workspaceId, password };

  const response = await fetch(endpoint, {
    method,
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    if (response.status === 401) {
      toast.error("You need to be logged in to create a sandbox");
      window.location.href = "/login?callbackUrl=" + encodeURIComponent(window.location.pathname);
      throw new Error("Unauthorized");
    }
    if (response.status === 403) {
      toast.error("You don't have access to this workspace");
      throw new Error("Access denied");
    }
    throw new Error("Failed to create sandbox session");
  }

  const { sessionInfo, sandboxId: newSandboxId, workspace, externalId } = await response.json();
  return { sessionInfo, newSandboxId, workspace, externalId };
}

export async function connectSandbox(workspaceId?: string, snapshotId?: string) {
  try {
    console.log("Connecting Sandbox", { workspaceId, snapshotId });
    const { sessionInfo, newSandboxId, workspace, externalId } = await fetchSessionInfo(workspaceId, snapshotId);

    // TODO: for now we just refresh, we should reset files, previews, terminals, etc.
    if (snapshotId) {
      console.log("Reloading page for snapshot");
      window.location.reload();
    }

    // TODO: this should happens in workbench store, also fetchSessionInfo should return the full workspace info
    // Store database IDs if provided
    sandboxId.set(newSandboxId);
    workbenchStore.workspaceId.set(workspace.id);
    workbenchStore.title.set(workspace.title);
    workbenchStore.projectId.set(workspace.projectId);

    workspacesStore.setCurrentWorkspace({
      id: workspace.id,
      title: workspace.title,
      projectId: workspace.projectId,
      createdAt: new Date(),
      updatedAt: new Date(),
      chats: [],
    });

    // Connect to the sandbox with the session info
    const sandboxSession = await connectToSandbox({
      session: sessionInfo,
      getSession: async (id) => {
        const { sessionInfo, newSandboxId, workspace, externalId } = await fetchSessionInfo(workspaceId);
        console.log("Sandbox reconnected", newSandboxId, sessionInfo);
        return sessionInfo;
      },
    });
    // TODO: capire come limitare l'uso o riconnettere:
    sandboxSession.keepActiveWhileConnected(true);

    sandbox.set(sandboxSession);
    console.log("Sandbox connected", sessionInfo);
    return sandboxSession;
  } catch (error) {
    console.error("Failed to initialize sandbox:", error);
    if (!(error instanceof Error && (error.message === "Unauthorized" || error.message === "Access denied"))) {
      toast.error("Failed to initialize sandbox");
    }
    throw error;
  }
}

export async function connectFromUrl(slug: string) {
  // Avoid reinitializing if already done
  if (isStarted.get() == slug) return sandbox.get();
  isStarted.set(slug);

  try {
    console.log("Initializing sandbox", slug);
    if (slug === "new") {
      // Create a new sandbox without an ID
      const sandboxSession = await connectSandbox();

      if (sandboxSession?.id) {
        // Update URL without refreshing the page
        console.log("New sandbox created for workspace:", workbenchStore.workspaceId.get());
        window.history.pushState({}, "", `/p/${workbenchStore.workspaceId.get()}-${chatStore.chatId.get()}`);
      }
    } else {
      // Check if slug contains a chat ID (format: workspaceId-chatId)
      const [workspaceId, chatId] = slug.split("-");
      if (!workspaceId) {
        throw new Error("Invalid workspace ID");
      }

      workbenchStore.workspaceId.set(workspaceId);

      // If a chat ID is present, load it
      if (chatId && chatId !== "0") {
        // Load chat using the chat store function
        await chatStore.loadChat(chatId);
      }

      // Connect to existing workspace using the workspace ID part
      await connectSandbox(workspaceId);
    }
    // Show workbench when sandbox is connected
    workbenchStore.showWorkbench.set(true);
  } catch (error) {
    console.error("Failed to initialize sandbox:", error);
    if (error instanceof Error && error.message === "Access denied") {
      // Already handled with toast in connectSandbox
    } else if (error instanceof Error && error.message === "Unauthorized") {
      // Redirect already handled in connectSandbox
    } else {
      toast.error("Failed to initialize sandbox");
    }
    throw error;
  }
}

export async function rebootSandbox() {
  try {
    const currentWorkspaceId = workbenchStore.workspaceId.get();

    if (!currentWorkspaceId) {
      toast.error("No active workspace to reboot");
      return;
    }

    // Set streaming to true to block edits during reboot
    workbenchStore.isStreaming.set(true);

    const response = await fetch("/api/sandbox/reboot", {
      method: "POST",
      body: JSON.stringify({ workspaceId: currentWorkspaceId }),
    });

    if (!response.ok) {
      // Reset streaming state on error
      workbenchStore.isStreaming.set(false);

      if (response.status === 401) {
        toast.error("You need to be logged in to reboot the sandbox");
        window.location.href = "/login?callbackUrl=" + encodeURIComponent(window.location.pathname);
        throw new Error("Unauthorized");
      }
      if (response.status === 403) {
        toast.error("You don't have access to this workspace");
        throw new Error("Access denied");
      }
      throw new Error("Failed to reboot sandbox");
    }

    const { sessionInfo, sandboxId: sId, workspace, externalId } = await response.json();

    console.log("Rebooted sandbox", sId);

    // Update sandbox connection with the new session info
    // TODO: not clear how to reconnect:
    /*const sandboxSession = await connectToSandbox(sessionInfo);
    sandboxSession.keepActiveWhileConnected(true);
    sandbox.set(sandboxSession);*/

    toast.success("Sandbox rebooted successfully");

    window.location.reload();

    // Reset streaming state after successful reboot
    workbenchStore.isStreaming.set(false);

    return;
  } catch (error) {
    // Reset streaming state on any error
    workbenchStore.isStreaming.set(false);

    console.error("Failed to reboot sandbox:", error);
    if (!(error instanceof Error && (error.message === "Unauthorized" || error.message === "Access denied"))) {
      toast.error("Failed to reboot sandbox");
    }
    throw error;
  }
}

export async function forkWorkspace() {
  try {
    const currentWorkspaceId = workbenchStore.workspaceId.get();
    const currentPassword = workbenchStore.password.get();

    if (!currentWorkspaceId || !currentPassword) {
      toast.error("No active workspace to fork");
      return;
    }

    const response = await fetch("/api/workspaces/fork", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: currentWorkspaceId,
        password: currentPassword,
      }),
    });

    if (!response.ok) {
      if (response.status === 401) {
        toast.error("You need to be logged in to fork a workspace");
        window.location.href = "/login?callbackUrl=" + encodeURIComponent(window.location.pathname);
        throw new Error("Unauthorized");
      }
      if (response.status === 403) {
        toast.error("You don't have access to this workspace");
        throw new Error("Access denied");
      }
      throw new Error("Failed to fork workspace");
    }

    const { workspaceId: forkedWorkspaceId, chatId } = await response.json();

    // Redirect to the new workspace
    window.location.href = `/p/${forkedWorkspaceId}-${chatId}`;
  } catch (error) {
    console.error("Failed to fork workspace:", error);
    if (!(error instanceof Error && (error.message === "Unauthorized" || error.message === "Access denied"))) {
      toast.error("Failed to fork workspace");
    }
    throw error;
  }
}
