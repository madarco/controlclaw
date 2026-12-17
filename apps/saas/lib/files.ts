import { Sandbox, SandboxClient } from "@codesandbox/sdk";
import path from "path-browserify";
import { minimatch } from "minimatch";
// @ts-ignore - istextorbinary is not typed
import { getEncoding } from "istextorbinary";
import { getFirstInteractiveShell, runCommand, runInInteractiveShell } from "./shells";

// Constants
export const IGNORED_PATHS = [
  ".git",
  "node_modules",
  ".devcontainer",
  ".codesandbox",
  ".vscode",
  ".next",
  ".turbo",
  ".husky",
  ".cache",
  "dist",
  ".expo",
  "package-lock.json",
  "yarn.lock",
  ".pnpm-store",
  "venv/",
  "__pycache__/",
];

/**
 * Checks if a path should be ignored during file operations
 */
export function shouldIgnorePath(filePath: string, ignoreContent?: string): boolean {
  // Check against hardcoded ignored paths
  if (IGNORED_PATHS.some((ignoredPath) => filePath.includes(`/${ignoredPath}/`) || filePath.endsWith(`/${ignoredPath}`))) {
    return true;
  }

  // If no ignore content, only check hardcoded paths
  if (!ignoreContent) {
    return false;
  }

  // Parse and check .gitignore patterns
  const patterns = ignoreContent
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#")); // Remove comments and empty lines

  // Convert filePath to relative path for glob matching
  const relativePath = filePath.startsWith("/") ? filePath.slice(1) : filePath;

  return patterns.some((pattern) => {
    // Handle directory patterns (ending with /)
    if (pattern.endsWith("/")) {
      let dirPattern = pattern.slice(0, -1);
      if (pattern.startsWith("/")) {
        dirPattern = dirPattern.slice(1);
      }
      return minimatch(relativePath, `**/${dirPattern}/**`) || minimatch(relativePath, `**/${dirPattern}`);
    }

    // Handle glob patterns
    return minimatch(relativePath, pattern) || minimatch(relativePath, `**/${pattern}`);
  });
}

/**
 * Recursively loads file paths from a directory and returns them in a tree-formatted text structure
 * @param sandbox The sandbox instance with fs access
 * @param dirPath The directory path to start from
 * @param depth The current depth in the file tree
 * @param treeOutput Optional array to accumulate tree output
 * @returns Array containing the tree-formatted file paths
 */
export async function loadFilesRecursively(
  sandbox: SandboxClient,
  dirPath: string,
  depth: number = 0,
  treeOutput: string[] = [],
  maxDepth: number = 3
): Promise<string[]> {
  if (shouldIgnorePath(dirPath)) return treeOutput;

  if (depth > maxDepth) return treeOutput;

  try {
    const entries = await sandbox.fs.readdir(dirPath);
    const ignoreFile = entries.find((entry) => entry.name === ".gitignore");
    const ignoreContent = ignoreFile && (await sandbox.fs.readTextFile(path.join(dirPath, ".gitignore")));

    // Sort entries: directories first, then files
    const sortedEntries = [...entries].sort((a, b) => {
      const aIsDir = a.type === "directory";
      const bIsDir = b.type === "directory";
      if (aIsDir && !bIsDir) return -1;
      if (!aIsDir && bIsDir) return 1;

      // Sort alphabetically within same type
      const aName = typeof a === "string" ? a : a.name;
      const bName = typeof b === "string" ? b : b.name;
      return aName.localeCompare(bName);
    });

    // Filter entries that should not be ignored
    const filteredEntries = sortedEntries.filter((entry) => {
      const entryName = typeof entry === "string" ? entry : entry.name;
      const fullPath = path.join(dirPath, entryName);
      return !shouldIgnorePath(fullPath, ignoreContent);
    });

    // If more than 10 files, only show the first 10 and add a summary
    const entriesToShow = filteredEntries.length > 10 ? filteredEntries.slice(0, 10) : filteredEntries;

    for (const entry of entriesToShow) {
      // Handle both string entries and object entries with name property
      const entryName = typeof entry === "string" ? entry : entry.name;
      const fullPath = path.join(dirPath, entryName);

      const indentation = "  ".repeat(depth);
      const isDirectory = entry.type === "directory";

      if (isDirectory) {
        treeOutput.push(`${indentation}${entryName}/`);
        // Recursively load directory contents
        await loadFilesRecursively(sandbox, fullPath, depth + 1, treeOutput);
      } else {
        treeOutput.push(`${indentation}${entryName}`);
      }
    }

    // Add summary line if there are more than 10 files
    if (filteredEntries.length > 10) {
      const indentation = "  ".repeat(depth);
      const remainingCount = filteredEntries.length - 10;
      treeOutput.push(`${indentation}...${remainingCount} more`);
    }
  } catch (error) {
    console.error(`Failed to load files from ${dirPath}`, error);
  }

  return treeOutput;
}

/**
 * Builds a file tree representation of a directory
 * @param sandbox The sandbox instance with fs access
 * @param rootDir The root directory to start from
 * @returns A string with the tree-formatted file paths
 */
export async function buildFileTree(sandbox: SandboxClient, rootDir: string, maxDepth: number = 3): Promise<string> {
  if (maxDepth > 3) {
    maxDepth = 3;
  }
  const maxFilesPerRootFolder = 20;
  const comand = `tree --filelimit ${maxFilesPerRootFolder} -L ${maxDepth} -I '${IGNORED_PATHS}'`;

  let output = await runCommand(sandbox, comand, { cwd: rootDir });

  // Sanity truncate the result to 10000 characters
  if (output.length > 10000) {
    output = output.slice(0, 10000) + "<truncated>";
  }
  console.log("Files listed", output);
  return output;
}

/**
 * @deprecated Use buildFileTree instead
 * Builds a context string with all file contents
 * @param sandbox The sandbox instance with fs access
 * @param rootDir The root directory to start from
 * @returns A string with all file contents wrapped in file tags
 */
export async function buildFilesContext(sandbox: any, rootDir: string): Promise<string> {
  console.warn("buildFilesContext is deprecated. Use buildFileTree instead.");
  // Maintain backward compatibility
  const filesTree = await buildFileTree(sandbox, rootDir);
  return filesTree;
}

export function decodeFileContent(buffer?: Uint8Array): string {
  if (!buffer || buffer.byteLength === 0) return "";

  const utf8TextDecoder = new TextDecoder("utf8", { fatal: true });
  try {
    return utf8TextDecoder.decode(buffer);
  } catch (error) {
    console.log(error);
    return "";
  }
}

export function isBinaryFile(buffer: Uint8Array | undefined): boolean {
  if (!buffer) return false;
  return getEncoding(convertToBuffer(buffer), { chunkLength: 100 }) === "binary";
}

/**
 * Converts a `Uint8Array` into a Node.js `Buffer` by copying the prototype.
 * Avoids expensive copies by using the same underlying array buffer.
 */
export function convertToBuffer(view: Uint8Array): Buffer {
  const buffer = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  Object.setPrototypeOf(buffer, Buffer.prototype);
  return buffer as Buffer;
}

export function cleanupMarkdownSyntax(content: string) {
  const codeBlockRegex = /^\s*```\w*\n([\s\S]*?)\n\s*```\s*$/;
  const match = content.match(codeBlockRegex);
  if (match) {
    content = match[1]; // Remove common leading 4-space indent
  }

  return content.replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
