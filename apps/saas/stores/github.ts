import { WORK_DIR } from "@/lib/constants";
import * as sandboxStore from "@/stores/sandbox";
import * as workspacesStore from "@/stores/workspaces";
import { atom, WritableAtom } from "nanostores";

export const diffText: WritableAtom<string | undefined> = globalThis.__HMR_DIFF_TEXT || atom<string | undefined>();
export const isPushing = globalThis.__HMR_IS_PUSHING || atom<boolean>(false);
export const isPulling = globalThis.__HMR_IS_PULLING || atom<boolean>(false);
export const isCreateBranch = globalThis.__HMR_IS_CREATE_BRANCH || atom<boolean>(false);
export const isSwitchBranch = globalThis.__HMR_IS_SWITCH_BRANCH || atom<boolean>(false);

export async function getDiff() {
  const cwd = WORK_DIR;

  // Ensure the sandbox is available
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) return false;

  try {
    console.log("Getting diff");
    const output = await sandbox.commands.run("git diff | cat", { cwd: cwd });
    console.log("Diff output", output);
    diffText.set(output);
    return true;
  } catch (e) {
    console.log(e);
  }

  return false;
}

// if initialize = true then repoUrl should not empty
export async function pushCode(session: any, { initialize = false, repoUrl = "", accessToken = "" } = {}) {
  const cwd = WORK_DIR;

  if (initialize && repoUrl.length == 0) {
    return { success: false, message: "The repoUrl can't be empty if initialize is true." };
  }

  isPushing.set(true);
  // Ensure the sandbox is available
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) {
    isPushing.set(false);
    return { success: false, message: "No sandbox sesson found" };
  }

  if (initialize) {
    try {
      await sandbox.commands.run("git init", { cwd: cwd });
    } catch (e) {
      console.log(e);
    }
  }

  // Add Author identity
  try {
    await sandbox.commands.run(`git config user.email "${session?.user?.email}"`, { cwd: cwd });
  } catch (e) {
    console.log(e);
  }

  try {
    await sandbox.commands.run(`git config user.name "${session?.user?.name}"`, { cwd: cwd });
  } catch (e) {
    console.log(e);
  }

  try {
    // Check if there are changes to commit
    const status = await sandbox.commands.run("git status --porcelain", { cwd: cwd });
    if (!status.trim()) {
      isPushing.set(false);
      return { success: false, message: "No changes to commit" };
    }
  } catch (e) {
    console.log(e);
  }

  try {
    await sandbox.commands.run("rm -r ../.git", { cwd: cwd });
  } catch (e) {
    console.log(e);
  }

  try {
    // Add all changes
    await sandbox.commands.run("git add .", { cwd: cwd });

    // Commit
    await sandbox.commands.run(`git commit -m ${initialize ? '"Initial commit"' : '"Auto commit"'}`, { cwd: cwd });
  } catch (e) {
    console.log(e);
  }

  if (initialize) {
    const authenticatedRepositoryUrl = repoUrl.replace("https://github.com/", `https://${accessToken}@github.com/`);
    try {
      await sandbox.commands.run(`git branch -M main && git remote add origin ${authenticatedRepositoryUrl}`, { cwd: cwd });
    } catch (e) {
      console.log(e);
    }
  }

  try {
    // Push Changes
    await sandbox.commands.run(initialize ? "git push --set-upstream origin main" : "git push", { cwd: cwd });
    isPushing.set(false);
    return { success: true, message: "Changes pushed successfully" };
  } catch (e) {
    console.log(e);
  }

  isPushing.set(false);
  return { success: false, message: "Failed to push changes" };
}

export async function pullCode() {
  const cwd = workspacesStore.hasGitRepo ? `${WORK_DIR}/project` : WORK_DIR;

  isPulling.set(true);
  // Ensure the sandbox is available
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) {
    isPulling.set(false);
    return { success: false, message: "No sandbox sesson found" };
  }

  try {
    // Pull Changes
    await sandbox.commands.run(`git pull`, { cwd: cwd });
    isPulling.set(false);
    return { success: true, message: "Pull changes successfully" };
  } catch (e) {
    console.log(e);
  }

  isPulling.set(false);
  return { success: false, message: "Failed to pull changes" };
}

export async function createBranch(branch: string) {
  const cwd = workspacesStore.hasGitRepo ? `${WORK_DIR}/project` : WORK_DIR;

  isCreateBranch.set(true);
  // Ensure the sandbox is available
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) {
    isCreateBranch.set(false);
    return { success: false, message: "No sandbox sesson found" };
  }

  try {
    // Create new branch
    await sandbox.commands.run(`git switch -c ${branch}`, { cwd: cwd });

    // Push Changes
    await sandbox.commands.run(`git push --set-upstream origin ${branch}`, { cwd: cwd });

    isCreateBranch.set(false);
    return { success: true, message: "Created new branch successfully" };
  } catch (e) {
    console.log(e);
  }

  isCreateBranch.set(false);
  return { success: false, message: "Failed to create new branch" };
}

export async function switchBranch(branch: string) {
  const cwd = WORK_DIR;

  isSwitchBranch.set(true);
  // Ensure the sandbox is available
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) {
    isSwitchBranch.set(false);
    return { success: false, message: "No sandbox sesson found" };
  }

  // Fetch branches
  try {
    await sandbox.commands.run("git fetch origin", { cwd: cwd });
  } catch (e) {
    console.log(e);
  }

  try {
    // Push Changes
    await sandbox.commands.run(`git switch ${branch}`, { cwd: cwd });
    isSwitchBranch.set(false);
    return { success: true, message: "Switched branch successfully" };
  } catch (e) {
    console.log(e);
  }

  isSwitchBranch.set(false);
  return { success: false, message: "Failed to switch branch" };
}

export async function createRepo(repoName: string) {
  const response = await fetch("/api/project/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoName,
    }),
  });

  if (response.status === 401) {
    return { success: false, message: "You need to be logged in to create new repository." };
  }

  if (response.status === 403) {
    const data = await response.json();
    if (data.needsConnection) {
      return { success: false, message: "GitHub account not connected. Please connect your GitHub account.", needsConnection: true };
    }
  }

  if (!response.ok) {
    throw new Error("Failed to create repository");
  }

  const result = await response.json();
  return { success: true, message: "New repo created successfully", result: result };
}

export async function saveOnGithub() {
  const sandbox = sandboxStore.sandbox.get();
  if (!sandbox) return;

  // Move all visible files to temp folder
  try {
    await sandbox.commands.run("mkdir ../temp && mv * ../temp", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }

  // Move all hidden files excepted . and ..
  try {
    await sandbox.commands.run("mv .[^.]* ../temp", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }

  // Back .codesandbox and .devcontainer
  try {
    await sandbox.commands.run("mv ../temp/.codesandbox ../temp/.devcontainer ./", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }

  // Remove .git of root
  try {
    await sandbox.commands.run("rm -r ../temp/.git", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }

  // Create project inside workspace folder
  try {
    await sandbox.commands.run("mkdir project", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }

  // Move all visible files to project folder
  try {
    await sandbox.commands.run("mv ../temp/* project/", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }

  // Move hidden files to project folder
  try {
    await sandbox.commands.run("mv ../temp/.[^.]* project/", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }

  // Remove temp folder
  try {
    await sandbox.commands.run("rm -r ../temp", { cwd: WORK_DIR });
  } catch (e) {
    console.log(e);
  }
}

// HMR setup
declare global {
  var __HMR_DIFF_TEXT: WritableAtom<string | undefined> | undefined;
  var __HMR_IS_PUSHING: WritableAtom<boolean> | undefined;
  var __HMR_IS_PULLING: WritableAtom<boolean> | undefined;
  var __HMR_IS_CREATE_BRANCH: WritableAtom<boolean> | undefined;
  var __HMR_IS_SWITCH_BRANCH: WritableAtom<boolean> | undefined;
}
globalThis.__HMR_DIFF_TEXT = diffText;
globalThis.__HMR_IS_PUSHING = isPushing;
globalThis.__HMR_IS_PULLING = isPulling;
globalThis.__HMR_IS_CREATE_BRANCH = isCreateBranch;
globalThis.__HMR_IS_SWITCH_BRANCH = isSwitchBranch;
