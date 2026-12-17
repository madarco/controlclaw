import { Atom, atom, computed, map, task, MapStore, WritableAtom } from "nanostores";
import * as sandboxStore from "./sandbox";
import { SandboxSession, Terminal, SandboxClient } from "@codesandbox/sdk";
import { formatText, getShells, Shell } from "@/lib/shells";
import { WORK_DIR } from "@/lib/constants";

export interface ITerminal {
  readonly cols?: number;
  readonly rows?: number;

  reset: () => void;
  write: (data: string) => void;
  onData: (cb: (data: string) => void) => void;
}

export type TerminalEntry = {
  shell: Shell; // The SDK's Shell object with a fix
  terminal?: ITerminal; // The XTerm.js instance, optional
  placeholder?: boolean; // True if the shell exists but UI hasn't provided ITerminal yet
  status?: "RUNNING" | "CLOSED"; // Mimic the underlyning status from the Shell, but also if the shell disappear
  initialOutput?: string;
};

// Store states
export const terminals = globalThis.__TERMINALS_STORE || map<Record<string, TerminalEntry | undefined>>({});
export const activeTerminalId = globalThis.__ACTIVE_TERMINAL_ID || atom<string | null>(null);
export const orderedShellIds = globalThis.__ORDERED_SHELL_IDS || atom<string[]>([]);
export const isPollingActive = globalThis.__IS_POLLING_ACTIVE || atom<boolean>(false);
export const pollingInterval = globalThis.__POLLING_INTERVAL || atom<number>(5000); // 5 seconds by default
export const pollingPaused = globalThis.__POLLING_PAUSED || atom<boolean>(false);

// Function to sync shells from sandbox with our terminal store
async function syncShells(sandbox: SandboxClient) {
  if (!sandbox) return;

  try {
    // Load existing shells and set up terminals for them
    const shells = await getShells(sandbox);
    const runningShells = shells.filter((shell) => shell.shell.status === "RUNNING"); // Skip system shells
    const runningShellIds = runningShells.map((shell) => shell.id || (shell as any).shell.shellId);

    const currentShellIds = orderedShellIds.get();
    const newShellIds: string[] = [];
    const currentTerminals = terminals.get();

    // Mark shells that are no longer running as closed
    for (const id of Object.keys(currentTerminals)) {
      const entry = currentTerminals[id];
      if (entry && !runningShellIds.includes(id)) {
        // This shell is no longer running, mark as closed
        terminals.setKey(id, { ...entry, status: "CLOSED" });
      }
    }

    // Add new shells
    for (const shell of runningShells) {
      // Supports also Commands:
      const shellId = shell.id || (shell as any).shell.shellId;
      if (!currentTerminals[shellId]) {
        // This is a new shell we haven't seen before
        const openedShell = shell;

        const output = await openedShell.open();

        terminals.setKey(shellId, {
          shell: openedShell as any as Shell,
          placeholder: true,
          status: "RUNNING",
          initialOutput: output,
        });

        if (!currentShellIds.includes(shellId)) {
          // Ensure not to add duplicates if already present
          newShellIds.push(shellId);
        }
      } else {
        // Update existing shell to ensure its status is RUNNING
        const entry = currentTerminals[shellId];
        if (entry && entry.status !== "RUNNING") {
          terminals.setKey(shell.id, { ...entry, status: "RUNNING" });
        }
      }
    }

    if (newShellIds.length > 0) {
      orderedShellIds.set([...currentShellIds, ...newShellIds]);
    }

    if (activeTerminalId.get() === null && orderedShellIds.get().length > 0) {
      activeTerminalId.set(orderedShellIds.get()[0]);
    }
  } catch (error) {
    console.error("Failed to sync shells:", error);
  }
}

// Start polling for new shells
function startPolling(sandbox: SandboxClient) {
  if (isPollingActive.get()) return; // Already polling

  const interval = setInterval(() => {
    if (!isPollingActive.get()) {
      clearInterval(interval);
      return;
    }
    // Skip if disabled:
    if (pollingPaused.get()) {
      return;
    }

    syncShells(sandbox);
  }, pollingInterval.get());

  isPollingActive.set(true);

  // Return cleanup function
  return () => {
    clearInterval(interval);
    isPollingActive.set(false);
  };
}

// Initialize sandbox connection
sandboxStore.sandbox.listen((sandbox) => {
  if (!sandbox) return;

  task(async () => {
    // Initial sync of shells
    await syncShells(sandbox as SandboxClient);

    // Start polling for changes
    const stopPolling = startPolling(sandbox as SandboxClient);

    // Return cleanup function
    return () => {
      if (stopPolling) stopPolling();
    };
  });
});

export function setActiveTerminalById(shellId: string) {
  if (orderedShellIds.get().includes(shellId)) {
    activeTerminalId.set(shellId);
  }
}

export async function requestNewTerminal() {
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) return;

  try {
    const newShell = await sandbox.terminals.create("bash", {
      cwd: WORK_DIR,
      dimensions: {
        cols: 120,
        rows: 24,
      },
    });

    terminals.setKey(newShell.id, { shell: newShell as any as Shell, placeholder: true });
    orderedShellIds.set([...orderedShellIds.get(), newShell.id]);
    activeTerminalId.set(newShell.id);
  } catch (error: any) {
    // Handle error appropriately, perhaps log it or show a notification
    console.error("Failed to create new shell:", error);
    // Potentially, we could write to a generic error display if no terminal is active
    // For now, just logging.
  }
}

export async function attachActualTerminal(shellId: string, terminal: ITerminal) {
  const sandbox = sandboxStore.sandbox.get(); // Should ideally not be needed if shell object is sufficient
  if (!sandbox) return; // Or handle error if sandbox is lost

  const entry = terminals.get()[shellId];
  if (!entry || !entry.shell) {
    console.error("Cannot attach terminal: shell entry not found or shell missing for id:", shellId);
    terminal.write(formatText.red(`Failed to attach terminal: No shell found for ID ${shellId}\n`));
    return;
  }

  const { shell } = entry;

  // Update the store entry
  terminals.setKey(shellId, { ...entry, terminal, placeholder: false });

  // Set up bi-directional communication
  // It's possible the shell was already disposed if this takes too long or due to other race conditions
  try {
    // Write existing output
    terminal.write(entry.initialOutput ?? "");
    // Attach listeners
    const disposable = shell.onOutput((data) => terminal.write(data));
    //TODO: store disposable and get rid of it when the terminal is closed/killes
    terminal.onData((data) => shell.write(data));
  } catch (error: any) {
    console.error(`Error setting up communication for shell ${shellId}:`, error);
    terminal.write(formatText.red(`Error connecting to shell ${shellId}: ${error.message}\n`));
    // Consider cleaning up this terminal entry or marking it as errored
  }
}

export function killTerminalByShellId(shellIdToKill: string) {
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) return;

  const entry = terminals.get()[shellIdToKill];

  if (entry && entry.shell) {
    if (entry.shell.shell.status === "RUNNING") {
      entry.shell.kill(); // Kill the actual shell process
    }
  }

  terminals.setKey(shellIdToKill, undefined); // Remove from the map

  const currentOrderedIds = orderedShellIds.get();
  const newOrderedIds = currentOrderedIds.filter((id) => id !== shellIdToKill);
  orderedShellIds.set(newOrderedIds);

  if (activeTerminalId.get() === shellIdToKill) {
    if (newOrderedIds.length > 0) {
      // Try to set the next terminal as active, or the previous one if it was the last
      const oldIndex = currentOrderedIds.indexOf(shellIdToKill);
      const newActiveIndex = Math.min(oldIndex, newOrderedIds.length - 1);
      activeTerminalId.set(newOrderedIds[Math.max(0, newActiveIndex)]);
    } else {
      activeTerminalId.set(null); // No terminals left
    }
  }
}

export function setPollingConfiguration(isActive: boolean, interval?: number) {
  isPollingActive.set(isActive);
  if (interval) pollingInterval.set(interval);

  // If turning on polling and there's a sandbox, restart the polling
  if (isActive) {
    const sandbox = sandboxStore.sandbox.get();
    if (sandbox) {
      startPolling(sandbox);
    }
  }
}

export function setPollingPaused(paused: boolean) {
  console.log("Setting polling paused to", paused);
  if (paused) {
    pollingPaused.set(true);
  } else {
    // Wait 5s before setting it back to true
    setTimeout(() => {
      pollingPaused.set(false);
    }, 5000);
  }
}

export async function onTerminalResize(terminal: ITerminal) {
  // Sandbox does not support resizing a shell's PTY via a method like shell.resize().
  /*// Find the shellId associated with this terminal instance
  const allEntries = terminals.get();
  const shellId = Object.keys(allEntries).find((id) => {
    const entry = allEntries[id];
    return entry?.terminal === terminal;
  });

  if (!shellId || !allEntries[shellId]?.shell) {
    console.warn("Could not find shell for resizing terminal", terminal);
    return;
  }

  const shell = allEntries[shellId]!.shell!; // We know shell exists from the check above

  // SDK does not directly support resizing an open shell's PTY via a method like shell.resize().
  // The commented-out code suggests re-opening the shell, which is disruptive.
  // For now, this function remains a placeholder or would need a different SDK approach.
  // If the FitAddon in Terminal.tsx handles visual resizing and the backend shell
  // adapts or doesn't strictly need PTY dimensions updated post-creation, this might be fine.
  console.log("Terminal resize event for shell:", shellId, "cols:", terminal.cols, "rows:", terminal.rows);
  // Placeholder for terminal resize functionality
  // Implement when SDK supports it, or if current FitAddon behavior is sufficient.
  /*const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) return;

  const entry = Object.entries(terminals.get()).find(([_, entry]) => entry.terminal === terminal);

  if (entry && entry[1].shell) {
    const id = entry[0];
    let shell = entry[1].shell;
    shell.dispose();
    console.log("resizing shell", shell.id);
    shell = await sandbox.shells.open(shell.id, {
      ptySize: {
        cols: terminal.cols ?? 120,
        rows: terminal.rows ?? 24,
      },
    });
    // Set up bi-directional communication
    shell.onShellUpdated((shell) => {
      console.log("shell updated", shell);
    });
    shell.onOutput((data) => terminal.write(data));
    terminal.onData((data) => shell.write(data));
    terminals.setKey(id, { terminal, shell }); // This needs to conform to new TerminalEntry
    console.log("resized shell", shell.id);
  }*/
}

// HMR setup
declare global {
  var __TERMINALS_STORE: MapStore<Record<string, TerminalEntry | undefined>> | undefined;
  var __ACTIVE_TERMINAL_ID: WritableAtom<string | null> | undefined;
  var __ORDERED_SHELL_IDS: WritableAtom<string[]> | undefined;
  var __IS_POLLING_ACTIVE: WritableAtom<boolean> | undefined;
  var __POLLING_INTERVAL: WritableAtom<number> | undefined;
  var __POLLING_PAUSED: WritableAtom<boolean> | undefined;
}
globalThis.__TERMINALS_STORE = terminals;
globalThis.__ACTIVE_TERMINAL_ID = activeTerminalId;
globalThis.__ORDERED_SHELL_IDS = orderedShellIds;
globalThis.__IS_POLLING_ACTIVE = isPollingActive;
globalThis.__POLLING_INTERVAL = pollingInterval;
globalThis.__POLLING_PAUSED = pollingPaused;
