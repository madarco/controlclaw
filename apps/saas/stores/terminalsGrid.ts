import { atom, map, MapStore, WritableAtom } from "nanostores";
import { connectToSandbox } from "@codesandbox/sdk/browser";
import { SandboxClient } from "@codesandbox/sdk";
import * as terminalsStore from "./terminals";
import { toast } from "sonner";

export interface TerminalGridItem {
  id: string;
  title: string;
  workspaceId: string;
  sandboxId: string;
  externalId: string;
  sandbox?: SandboxClient;
  shellIds: string[];
  status: "connecting" | "connected" | "disconnected" | "error";
}

// Store states
export const terminalGridItems = globalThis.__TERMINAL_GRID_ITEMS || map<Record<string, TerminalGridItem>>({});
export const isCreatingTerminal = globalThis.__IS_CREATING_TERMINAL || atom<boolean>(false);

// Function to create a new terminal sandbox
export async function createTerminalSandbox(title?: string): Promise<TerminalGridItem | null> {
  if (isCreatingTerminal.get()) {
    return null;
  }

  isCreatingTerminal.set(true);

  try {
    const response = await fetch("/api/terminals/sandbox", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title }),
    });

    if (!response.ok) {
      if (response.status === 401) {
        toast.error("You need to be logged in to create a sandbox");
        window.location.href = "/login?callbackUrl=" + encodeURIComponent(window.location.pathname);
        throw new Error("Unauthorized");
      }
      throw new Error("Failed to create sandbox");
    }

    const { sessionInfo, sandboxId, workspace, externalId } = await response.json();

    // Connect to the sandbox
    const sandboxSession = await connectToSandbox({
      session: sessionInfo,
      getSession: async (id) => {
        // Re-fetch session if needed
        const refreshResponse = await fetch("/api/terminals/sandbox", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ workspaceId: workspace.id }),
        });
        const refreshData = await refreshResponse.json();
        return refreshData.sessionInfo;
      },
    });

    sandboxSession.keepActiveWhileConnected(true);

    const gridItem: TerminalGridItem = {
      id: `terminal-${Date.now()}`,
      title: workspace.title,
      workspaceId: workspace.id,
      sandboxId,
      externalId,
      sandbox: sandboxSession,
      shellIds: [],
      status: "connected",
    };

    // Add to store
    terminalGridItems.setKey(gridItem.id, gridItem);

    // Create initial terminal in this sandbox
    await createTerminalInSandbox(gridItem.id);

    toast.success(`Terminal ${gridItem.title} created successfully`);
    return gridItem;
  } catch (error) {
    console.error("Failed to create terminal sandbox:", error);
    if (!(error instanceof Error && error.message === "Unauthorized")) {
      toast.error("Failed to create terminal sandbox");
    }
    return null;
  } finally {
    isCreatingTerminal.set(false);
  }
}

// Function to create a terminal in a specific sandbox
export async function createTerminalInSandbox(gridItemId: string): Promise<string | null> {
  const gridItem = terminalGridItems.get()[gridItemId];
  if (!gridItem || !gridItem.sandbox) {
    console.error("Grid item or sandbox not found");
    return null;
  }

  try {
    const newShell = await gridItem.sandbox.terminals.create("bash", {
      dimensions: {
        cols: 120,
        rows: 24,
      },
    });

    // Update grid item with new shell ID
    const updatedShellIds = [...gridItem.shellIds, newShell.id];
    terminalGridItems.setKey(gridItemId, {
      ...gridItem,
      shellIds: updatedShellIds,
    });

    return newShell.id;
  } catch (error) {
    console.error("Failed to create terminal in sandbox:", error);
    toast.error("Failed to create terminal");
    return null;
  }
}

// Function to remove a terminal grid item
export function removeTerminalGridItem(gridItemId: string) {
  const gridItem = terminalGridItems.get()[gridItemId];
  if (gridItem && gridItem.sandbox) {
    try {
      // Dispose of the sandbox connection
      gridItem.sandbox.disconnect();
    } catch (error) {
      console.error("Error closing sandbox connection:", error);
    }
  }

  // Remove from store
  terminalGridItems.setKey(gridItemId, undefined as any);
}

// Function to get a sandbox session for a specific grid item
export function getSandboxForGridItem(gridItemId: string): SandboxClient | undefined {
  const gridItem = terminalGridItems.get()[gridItemId];
  return gridItem?.sandbox;
}

// Function to update grid item status
export function updateGridItemStatus(gridItemId: string, status: TerminalGridItem["status"]) {
  const gridItem = terminalGridItems.get()[gridItemId];
  if (gridItem) {
    terminalGridItems.setKey(gridItemId, {
      ...gridItem,
      status,
    });
  }
}

// HMR setup
declare global {
  var __TERMINAL_GRID_ITEMS: MapStore<Record<string, TerminalGridItem>> | undefined;
  var __IS_CREATING_TERMINAL: WritableAtom<boolean> | undefined;
}

globalThis.__TERMINAL_GRID_ITEMS = terminalGridItems;
globalThis.__IS_CREATING_TERMINAL = isCreatingTerminal;
