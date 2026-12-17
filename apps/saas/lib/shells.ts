import { SandboxSession, Terminal, SandboxClient, Command } from "@codesandbox/sdk";
import { withResolvers } from "./utils";
import { WORK_DIR } from "./constants";
import stripAnsi from "strip-ansi";

const SYSTEM_SHELL_OWNER_USERNAME = "csb-session-controlclaw";
export const KEY_UP = "\x1b[A";
export const KEY_DOWN = "\x1b[B";
export const KEY_ENTER = Buffer.from([0x0d]).toString();

export type Shell = Omit<Terminal, "shell"> & { shell: { status: "RUNNING" | "CLOSED"; ownerUsername: string } };

export async function getShells(sandbox: SandboxClient, includeCommands: boolean = false): Promise<Shell[]> {
  const shells = await sandbox.terminals.getAll();
  // Skip the first 1 shells (system shells)
  //console.log("shells", shells);
  const userShells = (shells as any as Shell[]).filter((shell) => shell.shell.ownerUsername === SYSTEM_SHELL_OWNER_USERNAME);

  if (includeCommands) {
    const commands = await sandbox.commands.getAll();
    userShells.push(...(commands as any as Shell[]));
  }
  //console.log("all shells/commands", userShells);

  return userShells;
}

export async function getFirstInteractiveShell(sandbox: SandboxClient, cwd: string = WORK_DIR) {
  const shells = await getShells(sandbox);

  for (const shellList of shells) {
    if ((shellList as any).command) {
      // Skip Commands:
      continue;
    }
    if (shellList.shell.status === "RUNNING") {
      // We need to open a new shell to get the output:
      const openedShell = await sandbox.terminals.get(shellList.id);

      if (!openedShell) {
        console.warn("Terminal not found from shell list", shellList.id);
        continue;
      }

      const data = await openedShell?.open();
      // get last line:
      const lastLine = data.split("\n").pop();
      if (lastLine) {
        // Check if last line is the prompt, where we hide a special osc sequence followed by "interactive":
        const [, osc] = lastLine.match(/\x1b\]654;([^\x07]+)\x07/) || [];
        console.log("lastLine", lastLine, osc);
        if (osc && osc.startsWith("interactive-exit")) {
          // Hack to ensure the shell run in the right cwd:
          const dirMatch = lastLine.match(/\x1b\[1;34m([^\x1b]+) /);
          const promptCwd = dirMatch ? dirMatch[1].trim() : null;
          if (promptCwd != cwd) {
            await openedShell.write(`cd ${cwd}\n`);
          }
          return openedShell; //NB: we'll dispose it later
        }
      }
    }
  }

  // No shell found:
  console.log("creating new shell");
  const shell = await sandbox.terminals.create("bash", {
    cwd: WORK_DIR,
    dimensions: {
      cols: 120,
      rows: 24,
    },
  });

  // Wait for the interactive prompt to appear
  const shellReady = withResolvers<void>();
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("Shell creation timeout")), 15 * 1000);
  });

  const unsubscribe = shell.onOutput((data) => {
    const lastLine = data.split("\n").pop();
    if (!lastLine) return;
    const [, osc] = lastLine.match(/\x1b\]654;([^\x07]+)\x07/) || [];
    if (osc && osc.startsWith("interactive-exit")) {
      shellReady.resolve();
    }
  });

  try {
    // Write an empty command to trigger the prompt
    shell.write("\n");
    await Promise.race([shellReady.promise, timeout]);
  } finally {
    unsubscribe.dispose();
  }

  // Now that we know the shell is ready, set the working directory if needed
  if (cwd != WORK_DIR) {
    shell.write(`cd ${cwd}\n`);
  }
  return shell;
}

export async function runInInteractiveShell(
  shell: Terminal,
  command: string,
  isDaemon = false,
  opts: {
    waitForString?: string | string[];
    timeoutSeconds?: number;
    sendRawCommand?: boolean;
  } = {},
): Promise<{ output: string; exitCode: number | null; timeout?: boolean; stringFound?: boolean | string }> {
  const commandFinished = withResolvers<void>();

  // Timeout but also the amount of time in seconds we wait to check the output in case is a server/daemon:
  let timeoutTime = opts.timeoutSeconds ?? (isDaemon ? 10 : 120);
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("Time out")), timeoutTime * 1000);
  });

  let isInteractive = false;
  let output = "";
  let exitCode = null;
  let started = false;
  let stringFound: boolean | string = false;

  // Capture output till the prompt is shown, and then also ask for the exit code with $?
  const unsubscribe = shell.onOutput(async (data) => {
    if (isInteractive || !started) return;

    output += data;

    if (opts.waitForString) {
      if (Array.isArray(opts.waitForString)) {
        for (const str of opts.waitForString) {
          if (output.includes(str)) {
            stringFound = str;
            break;
          }
        }
      } else {
        stringFound = output.includes(opts.waitForString);
      }

      if (stringFound) {
        commandFinished.resolve();
        return;
      }
    }

    const lastLine = data.split("\n").pop();
    if (!lastLine) return;
    const [, osc] = lastLine.match(/\x1b\]654;([^\x07]+)\x07/) || [];

    // NB: We have hidden "interactive" in the shell prompt to be able to detect the end of the command, this is done when we initialize the VM
    if (osc && osc.startsWith("interactive-exit")) {
      // We also hide the last exit code in the prompt:
      exitCode = parseInt(osc.split(":")[1], 10);
      isInteractive = true;
      commandFinished.resolve();
    }
  });

  try {
    // Wait for the shell to be ready so that we don't read the prompt and think the command finished:
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (opts.sendRawCommand) {
      shell.write(command);
    } else {
      // Clear any existing input in the prompt with \x15
      shell.write("\x15" + command + "\n");
    }
    started = true;

    try {
      await Promise.race([commandFinished.promise, timeout]);
    } catch (error) {
      if (isDaemon && error instanceof Error && error.message === "Time out") {
        return { output, exitCode: 0 };
      }
      return { output, exitCode: -1, timeout: true };
    }

    return { output, exitCode, stringFound };
  } finally {
    // Clean up the event listener
    unsubscribe?.dispose();
  }
}

/**
 * Similar to sandbox.commands.run, but with a timeout
 */
export async function runCommand(sandbox: SandboxClient, command: string, opts: { timeoutSeconds?: number; cwd?: string } = {}): Promise<string> {
  let timeoutTime = opts.timeoutSeconds || 30;
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("Time out")), timeoutTime * 1000);
  });
  const outputP = sandbox.commands.run(command, {
    cwd: opts.cwd || WORK_DIR,
  });

  const output = await Promise.race([outputP, timeout]);
  return output as string;
}

// Terminal colors and escape codes
const escapeCode = {
  reset: "\x1b[0m",
  ping: "\x1b[6n",
  clear: "\x1b[g",
  red: "\x1b[1;31m",
};

export const formatText = {
  red: (text: string) => `${escapeCode.red}${text}${escapeCode.reset}`,
};

export function stripEscapeCodes(text: string) {
  return stripAnsi(text);
}
