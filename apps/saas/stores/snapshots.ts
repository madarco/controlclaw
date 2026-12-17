import { atom, task } from "nanostores";
import { toast } from "sonner";
import * as workbenchStore from "./workbench";

export type Snapshot = {
  sandboxId: string;
  updatedAt: Date;
  number: number;
  title: string;
  isActive: boolean;
};

export const snapshots = atom<Snapshot[]>([]);

// Helper function to sort snapshots by updatedAt (desc) and number (desc)
function sortSnapshots(snaps: Snapshot[]): Snapshot[] {
  return [...snaps].sort((a, b) => {
    // First sort by updatedAt (most recent first)
    const dateA = new Date(a.updatedAt).getTime();
    const dateB = new Date(b.updatedAt).getTime();
    if (dateB !== dateA) {
      return dateB - dateA;
    }
    // Then by number (highest first)
    return b.number - a.number;
  });
}

// Load snapshots when workspaceId changes
workbenchStore.workspaceId.listen((workspaceId: string) => {
  console.log("snapshots", workspaceId, workbenchStore.isShared.get());
  if (workspaceId && !workbenchStore.isShared.get()) {
    task(async () => {
      await loadSnapshots(workspaceId);
    });
  }
});

export async function loadSnapshots(workspaceId: string) {
  try {
    const response = await fetch(`/api/sandbox/snapshot?workspaceId=${workspaceId}`);

    if (!response.ok) {
      if (response.status === 401) {
        toast.error("You need to be logged in to load snapshots");
        window.location.href = "/login?callbackUrl=" + encodeURIComponent(window.location.pathname);
        throw new Error("Unauthorized");
      }
      if (response.status === 403) {
        toast.error("You don't have access to this workspace");
        throw new Error("Access denied");
      }
      throw new Error("Failed to load snapshots");
    }

    const { snapshots: loadedSnapshots } = await response.json();
    snapshots.set(loadedSnapshots);
  } catch (error) {
    console.error("Failed to load snapshots:", error);
    if (!(error instanceof Error && (error.message === "Unauthorized" || error.message === "Access denied"))) {
      toast.error("Failed to load snapshots");
    }
    throw error;
  }
}

export async function createSnapshot(workspaceId: string) {
  try {
    const response = await fetch("/api/sandbox/snapshot", {
      method: "POST",
      body: JSON.stringify({ workspaceId }),
    });

    if (!response.ok) {
      if (response.status === 401) {
        toast.error("You need to be logged in to create a snapshot");
        window.location.href = "/login?callbackUrl=" + encodeURIComponent(window.location.pathname);
        throw new Error("Unauthorized");
      }
      if (response.status === 403) {
        toast.error("You don't have access to this workspace");
        throw new Error("Access denied");
      }
      throw new Error("Failed to create snapshot");
    }

    const { sandboxId, updatedAt, number, title, isActive } = await response.json();
    console.log("createSnapshot", { sandboxId, updatedAt, number, title, isActive });
    const currentSnapshots = snapshots.get();
    const maxNumber = Math.max(...currentSnapshots.map((snapshot) => snapshot.number));
    const updatedSnapshots = currentSnapshots.map((snapshot) => {
      if (snapshot.isActive) {
        // Increment the number of the active snapshot
        return { ...snapshot, number: maxNumber + 1, isActive: true, updatedAt: new Date() };
      }
      return snapshot;
    });

    // Add the new snapshot and sort the result
    snapshots.set(
      sortSnapshots([
        ...updatedSnapshots,
        {
          sandboxId,
          updatedAt: new Date(updatedAt), // Ensure updatedAt is a Date object
          number,
          title,
          isActive,
        },
      ])
    );

    return { sandboxId, updatedAt, number, title, isActive };
  } catch (error) {
    console.error("Failed to create snapshot:", error);
    if (!(error instanceof Error && (error.message === "Unauthorized" || error.message === "Access denied"))) {
      toast.error("Failed to create snapshot");
    }
    throw error;
  }
}

export async function updateSnapshotTitle(sandboxId: string, title: string) {
  try {
    const response = await fetch("/api/sandbox/title", {
      method: "PUT",
      body: JSON.stringify({ sandboxId, title }),
    });

    if (!response.ok) {
      if (response.status === 401) {
        toast.error("You need to be logged in to update a snapshot title");
        window.location.href = "/login?callbackUrl=" + encodeURIComponent(window.location.pathname);
        throw new Error("Unauthorized");
      }
      if (response.status === 403) {
        toast.error("You don't have access to this snapshot");
        throw new Error("Access denied");
      }
      throw new Error("Failed to update snapshot title");
    }

    const { sandboxId: updatedSandboxId, title: updatedTitle, updatedAt } = await response.json();

    // Update the snapshot in the store
    const currentSnapshots = snapshots.get();
    const updatedSnapshots = currentSnapshots.map((snapshot) => {
      if (snapshot.sandboxId === updatedSandboxId) {
        return {
          ...snapshot,
          title: updatedTitle,
          updatedAt: new Date(updatedAt),
        };
      }
      return snapshot;
    });

    snapshots.set(updatedSnapshots);
    return { sandboxId: updatedSandboxId, title: updatedTitle, updatedAt };
  } catch (error) {
    console.error("Failed to update snapshot title:", error);
    if (!(error instanceof Error && (error.message === "Unauthorized" || error.message === "Access denied"))) {
      toast.error("Failed to update snapshot title");
    }
    throw error;
  }
}
