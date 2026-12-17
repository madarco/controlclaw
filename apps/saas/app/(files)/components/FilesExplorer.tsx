"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  Copy,
  Download,
  FilePlus,
  FolderPlus,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  baseName,
  breadcrumbs,
  formatBytes,
  isEditable,
  joinPath,
  parentPath,
  FilesRequestError,
  ROOT,
  UnpairedError,
  type FileEntry,
  type FileSource,
  type ListResult,
  type Preview,
} from "../lib/files";
import { FileEditor, type SaveOutcome } from "./FileEditor";
import { FilePreview } from "./FilePreview";
import { FileTypeIcon } from "./FilePane";

/**
 * The agent's workspace, browsable. A tree on the left that loads one directory at a time, a
 * preview on the right, and the write actions behind the same role check the rest of the console
 * uses — `canWrite` is false for a read-only member, and the buttons are simply not there.
 *
 * It never touches `orpc` or `fetch` itself: everything goes through the `FileSource` it is
 * handed, which is the box over HTTPS in the console, a fixture tree on the demo page, and the
 * dev fake box under Playwright.
 */

export interface FilesExplorerProps {
  source: FileSource;
  /** Owners and admins. A member gets the same tree with no New folder, Upload, Rename or Delete. */
  canWrite: boolean;
  agentName: string;
  /**
   * What to do when the box says this browser holds no session. In the console this opens the
   * agent, which is what mints one — the same door the live browser uses.
   */
  onPair?: () => void;
  /**
   * The folder the tree opens on, when the box has it: OpenClaw's workspace by default, which is
   * where the agent's own files live. The root is still one click away on the breadcrumbs.
   */
  initialPath?: string;
}

/** OpenClaw's working folder, relative to the agent's home: SOUL.md, AGENTS.md, what it writes. */
export const OPENCLAW_WORKSPACE = ".openclaw/workspace";

interface DirState {
  entries: FileEntry[];
  truncated: boolean;
}

export function FilesExplorer({ source, canWrite, agentName, onPair, initialPath = OPENCLAW_WORKSPACE }: FilesExplorerProps) {
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set([ROOT]));
  const [busyDirs, setBusyDirs] = useState<Set<string>>(() => new Set());
  const [dirError, setDirError] = useState<string | null>(null);
  const [unpaired, setUnpaired] = useState(false);
  /** A valid pass that predates the write claim: the same fix as being unpaired, different words. */
  const [stalePass, setStalePass] = useState(false);

  const [cwd, setCwd] = useState<string>(ROOT);
  // Raised by any click that moves the tree, so the walk to `initialPath` below can tell
  // mid-await that someone got there first. A ref, because the walk is not re-rendered.
  const moved = useRef(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // On a phone the tree and the file are two views: opening a file shows the file, Back the tree.
  // From `lg` up both are side by side and this changes nothing.
  const [docView, setDocView] = useState(false);
  const split = useRef<HTMLDivElement>(null);

  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  // Bumped only when the file is re-read from the box, which is the one thing that must reset
  // the editor. A rename changes the preview's path and name without touching what is in it.
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [leaveAsk, setLeaveAsk] = useState(false);
  // What the leave-guard should do once someone has agreed to lose their changes.
  const pendingLeave = useRef<(() => void) | null>(null);

  const [creating, setCreating] = useState<"folder" | "file" | null>(null);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState<{ path: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<FileEntry & { path: string } | null>(null);
  const [acting, setActing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // Blob URLs are minted per image preview; the previous one is revoked when it is replaced.
  const lastBlob = useRef<string | null>(null);

  const handle = useCallback(
    (error: unknown, fallback: string) => {
      if (error instanceof UnpairedError) {
        setUnpaired(true);
        return null;
      }
      // The box says this browser's pass may not write, while this page is drawn for somebody who
      // may. That is a pass minted before passes said anything about the role, and pressing Open
      // replaces it — so it belongs on the same screen as "not signed in", not in a toast that
      // leaves an owner with a dead Save button and no idea what to do.
      if (canWrite && error instanceof FilesRequestError && error.code === "read_only") {
        setStalePass(true);
        return null;
      }
      console.error(error);
      return error instanceof Error ? error.message : fallback;
    },
    [canWrite],
  );

  /**
   * Load one directory and return what it holds — the caller must not read `dirs` for it.
   * `quiet` swallows the failure: the walk below opens folders nobody asked for, and a box that
   * refuses one of them must not put an error banner over a tree that is otherwise fine.
   */
  const loadDir = useCallback(
    async (path: string, quiet = false): Promise<ListResult | null> => {
      setBusyDirs((s) => new Set(s).add(path));
      try {
        const res: ListResult = await source.list(path);
        setDirs((d) => ({ ...d, [path]: { entries: res.entries, truncated: res.truncated } }));
        setDirError(null);
        setUnpaired(false);
        return res;
      } catch (error) {
        if (quiet) {
          console.error(error);
          return null;
        }
        const message = handle(error, "Couldn’t read that folder.");
        if (message) setDirError(message);
        return null;
      } finally {
        setBusyDirs((s) => {
          const next = new Set(s);
          next.delete(path);
          return next;
        });
      }
    },
    [source, handle],
  );

  /** Move the tree because someone asked for it, rather than because it opened there. */
  const goTo = useCallback((path: string) => {
    moved.current = true;
    setCwd(path);
  }, []);

  // Open on OpenClaw's own workspace when the box has one, walking down from the root so every
  // folder on the way is loaded and unfolded. If any segment is missing the tree stays at the
  // root rather than landing somewhere half way that nobody asked for.
  useEffect(() => {
    let cancelled = false;
    moved.current = false;
    // Unmounted, remounted by StrictMode, or clicked somewhere in the meantime: either way the
    // walk stops and leaves the tree where it is.
    const gone = () => cancelled || moved.current;
    void (async () => {
      let listing = await loadDir(ROOT);
      if (gone()) return;
      let at = ROOT;
      const opened: string[] = [];
      for (const part of initialPath.split("/").filter(Boolean)) {
        if (!listing?.entries.some((e) => e.name === part && e.kind === "dir" && !e.blocked)) return;
        at = joinPath(at, part);
        listing = await loadDir(at, true);
        if (!listing || gone()) return;
        opened.push(at);
      }
      if (!opened.length) return;
      setOpen((s) => new Set([...s, ...opened]));
      setCwd(at);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadDir, initialPath]);

  useEffect(
    () => () => {
      if (lastBlob.current) URL.revokeObjectURL(lastBlob.current);
    },
    [],
  );

  const toggleDir = (path: string) => {
    goTo(path);
    const wasOpen = open.has(path);
    // Outside the updater: React runs updaters twice under StrictMode, which would ask the box
    // for the same directory twice every time a folder is opened.
    if (!wasOpen && !dirs[path]) void loadDir(path);
    setOpen((s) => {
      const next = new Set(s);
      if (wasOpen) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  /** Show the file on a phone, scrolled so its header is in sight. */
  const showDoc = () => {
    setDocView(true);
    const top = split.current?.getBoundingClientRect().top;
    if (top !== undefined && top < 0) split.current?.scrollIntoView({ block: "start" });
  };

  const openFile = async (path: string): Promise<Preview | null> => {
    setSelected(path);
    showDoc();
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const result = await source.preview(path);
      if (lastBlob.current) URL.revokeObjectURL(lastBlob.current);
      lastBlob.current = result.kind === "image" ? result.url : null;
      setPreview(result);
      return result;
    } catch (error) {
      setPreview(null);
      const message = handle(error, "Couldn’t open that file.");
      setPreviewError(message);
      return null;
    } finally {
      setPreviewLoading(false);
    }
  };

  /**
   * Anything that would take an open editor away asks first when there are unsaved changes.
   * The action is parked rather than run, and the dialog at the bottom of the panel runs it.
   */
  const guard = (run: () => void) => {
    if (editing && dirty) {
      pendingLeave.current = run;
      setLeaveAsk(true);
      return;
    }
    run();
  };

  // The tab itself. The browser shows its own wording; all a page can do is ask for the prompt.
  useEffect(() => {
    if (!editing || !dirty) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [editing, dirty]);

  /** Write the editor's text back to the box. A null `expectMtime` is an explicit overwrite. */
  const saveFile = async (content: string, expectMtime: string | null): Promise<SaveOutcome> => {
    if (!selected) return "failed";
    const path = selected;
    try {
      const written = await source.write(path, content, { expectMtime });
      // The bytes just left this browser, so the pane can show them without asking for them back.
      setPreview((p) => (p?.kind === "text" ? { ...p, content, size: written.size, mtime: written.mtime } : p));
      setDirty(false);
      setEditing(false);
      await refresh(parentPath(path), path);
      toast.success(`${baseName(path)} saved`);
      return "saved";
    } catch (error) {
      if (error instanceof FilesRequestError && error.code === "changed") return "conflict";
      const message = handle(error, "Couldn’t save that file.");
      if (message) toast.error(message);
      return "failed";
    }
  };

  /** The conflict dialog's Reload: throw the editor's text away and read the file again. */
  const reloadForEdit = async () => {
    if (!selected) return;
    setDirty(false);
    const fresh = await openFile(selected);
    if (!isEditable(fresh, canWrite)) {
      setEditing(false);
      return;
    }
    // After the new preview, never before: the editor takes its text on mount, so remounting it
    // while the read is still in flight would only give it the text it already had.
    setEditorEpoch((n) => n + 1);
  };

  /**
   * Reload a directory, and close the preview when the file it was showing is no longer in it.
   * `loadDir`'s return value is what that is judged on: `dirs` here is the map as it was when
   * this closure was made, so it still holds the directory as it was BEFORE the write.
   */
  const refresh = async (dir: string, keep?: string) => {
    const fresh = await loadDir(dir);
    const open = keep ?? selected;
    if (!fresh || !open || parentPath(open) !== dir) return;
    if (!fresh.entries.some((e) => joinPath(dir, e.name) === open)) {
      setSelected(null);
      setPreview(null);
      setEditing(false);
    }
  };

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(`~/${path}`);
      toast.success("Path copied");
    } catch {
      toast.error("Your browser blocked copying to the clipboard.");
    }
  };

  const uploadFiles = async (dir: string, files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    for (const file of list) {
      setUploading(file.name);
      const target = joinPath(dir, file.name);
      try {
        await source.upload(target, file, false);
        toast.success(`${file.name} uploaded`);
      } catch (error) {
        if (error instanceof UnpairedError) {
          setUnpaired(true);
          break;
        }
        // The one refusal worth offering a way past, rather than only reporting. A toast action
        // and not window.confirm: a modal dialog stops the rest of the queue dead.
        if (error instanceof FilesRequestError && error.code === "exists") {
          const replace = async () => {
            try {
              await source.upload(target, file, true);
              toast.success(`${file.name} replaced`);
              await refresh(dir);
            } catch (retry) {
              const message = handle(retry, "Couldn’t replace that file.");
              if (message) toast.error(message);
            }
          };
          // It waits: a toast that took the only way past a refusal away after four seconds
          // would leave someone with a file they cannot upload and no way to say so.
          toast.error(`${file.name} is already in this folder.`, {
            duration: Infinity,
            closeButton: true,
            action: {
              label: "Replace",
              onClick: () => {
                void replace();
              },
            },
          });
          continue;
        }
        const message = handle(error, "Couldn’t upload that file.");
        if (message) toast.error(message);
      }
    }
    setUploading(null);
    if (!open.has(dir)) setOpen((s) => new Set(s).add(dir));
    await refresh(dir);
  };

  /** New folder and New file are the same dialog; a new file is created empty and opened to edit. */
  const createEntry = async () => {
    const kind = creating;
    const name = newName.trim();
    if (!kind || !name) return;
    setActing(true);
    const path = joinPath(cwd, name);
    try {
      if (kind === "folder") await source.mkdir(path);
      else await source.write(path, "", { create: true });
      setCreating(null);
      setNewName("");
      setOpen((s) => new Set(s).add(cwd));
      await refresh(cwd);
      toast.success(`${name} created`);
      if (kind === "file") {
        const fresh = await openFile(path);
        // A name with no extension the box can read as text opens as a preview, not an editor.
        if (isEditable(fresh, canWrite)) setEditing(true);
      }
    } catch (error) {
      const message = handle(error, `Could not create that ${kind}.`);
      if (message) toast.error(message);
    } finally {
      setActing(false);
    }
  };

  const doRename = async () => {
    if (!renaming) return;
    const name = renaming.name.trim();
    if (!name || name === baseName(renaming.path)) {
      setRenaming(null);
      return;
    }
    setActing(true);
    const dir = parentPath(renaming.path);
    try {
      const moved = joinPath(dir, name);
      await source.rename(renaming.path, moved);
      // The open file is the same file under a new name, so the preview follows it rather than
      // closing — but its heading has to follow too, or it keeps showing the name that is gone.
      const wasOpen = selected === renaming.path;
      if (wasOpen) {
        setSelected(moved);
        setPreview((p) => (p ? { ...p, path: moved, name } : p));
      }
      setRenaming(null);
      await refresh(dir, wasOpen ? moved : undefined);
      toast.success("Renamed");
    } catch (error) {
      const message = handle(error, "Couldn’t rename that item.");
      if (message) toast.error(message);
    } finally {
      setActing(false);
    }
  };

  const doDelete = async () => {
    if (!deleting) return;
    setActing(true);
    const dir = parentPath(deleting.path);
    try {
      await source.remove(deleting.path, deleting.kind === "dir");
      if (selected === deleting.path) {
        setSelected(null);
        setPreview(null);
        setEditing(false);
      }
      setDeleting(null);
      await refresh(dir);
      toast.success(`${deleting.name} deleted`);
    } catch (error) {
      const message = handle(error, "Couldn’t delete that item.");
      if (message) toast.error(message);
    } finally {
      setActing(false);
    }
  };

  if (unpaired || stalePass) {
    return (
      <div
        className="rounded-xl border border-line bg-surface px-6 py-10 text-center"
        data-testid={stalePass ? "files-stale-pass" : "files-unpaired"}
      >
        <span className="mx-auto mb-3 grid h-10 w-10 place-items-center rounded-full bg-bg-2 text-ink-2">
          <Lock className="h-[18px] w-[18px]" aria-hidden />
        </span>
        <h2 className="text-[16px] font-semibold text-ink">
          {stalePass ? `This browser’s pass for ${agentName} is out of date` : `This browser is not signed in to ${agentName}`}
        </h2>
        <p className="mx-auto mt-2 max-w-[52ch] text-[13.5px] text-pretty text-ink-2">
          {stalePass
            ? "It can read the files but not change them, because it is out of date. Open the agent to get a new one."
            : "The files are on your box, not on ControlClaw, so your browser needs the agent’s own pass to read them. Open the agent to get one. It lasts 12 hours."}
        </p>
        {onPair ? (
          <Button className="mt-4" variant="brand" onClick={onPair} data-testid="files-pair">
            Open {agentName}
          </Button>
        ) : null}
      </div>
    );
  }

  const crumbs = breadcrumbs(cwd);
  // A file is shown on a phone only while there is one to show: deleted or closed, it is the tree again.
  const docShown = docView && (selected !== null || previewLoading);
  const back = () => setDocView(false);

  return (
    <div
      data-testid="files-explorer"
      onDragOver={(e) => {
        if (!canWrite) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragging(false);
      }}
      onDrop={(e) => {
        if (!canWrite) return;
        e.preventDefault();
        setDragging(false);
        void uploadFiles(cwd, e.dataTransfer.files);
      }}
    >
      <div
        className={cn(
          "overflow-hidden rounded-xl border bg-surface transition-colors",
          dragging ? "border-brand ring-2 ring-brand-border" : "border-line",
        )}
      >
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-2.5">
          <nav
            aria-label="Folder"
            className="mr-auto flex min-w-0 flex-wrap items-center gap-0.5 font-mono text-[13px]"
            data-testid="files-breadcrumbs"
          >
            {crumbs.map((crumb, i) => {
              const last = i === crumbs.length - 1;
              return (
                <span key={crumb.path} className="flex min-w-0 items-center gap-0.5">
                  {i > 0 ? (
                    <span className="px-0.5 text-ink-2" aria-hidden>
                      /
                    </span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      goTo(crumb.path);
                      setOpen((s) => new Set(s).add(crumb.path));
                      if (!dirs[crumb.path]) void loadDir(crumb.path);
                    }}
                    aria-current={last ? "location" : undefined}
                    className={cn(
                      "max-w-[16rem] truncate rounded-md px-1.5 py-0.5 outline-none hover:bg-bg-2 focus-visible:ring-2 focus-visible:ring-brand",
                      last ? "font-semibold text-ink" : "text-ink-2",
                    )}
                  >
                    {crumb.path === ROOT ? (
                      <>
                        <span aria-hidden>~</span>
                        <span className="sr-only">Home</span>
                      </>
                    ) : (
                      crumb.name
                    )}
                  </button>
                </span>
              );
            })}
          </nav>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={() => void loadDir(cwd)}
            aria-label="Refresh"
            title="Refresh"
            data-testid="files-refresh"
          >
            {busyDirs.has(cwd) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </Button>
          {canWrite ? (
            <div className="flex flex-wrap items-center gap-1">
              <Button size="sm" variant="ghost" onClick={() => setCreating("folder")} data-testid="files-new-folder">
                <FolderPlus className="h-3.5 w-3.5" />
                New folder
              </Button>
              <Button size="sm" variant="ghost" onClick={() => guard(() => setCreating("file"))} data-testid="files-new-file">
                <FilePlus className="h-3.5 w-3.5" />
                New file
              </Button>
              <Button size="sm" variant="outline" onClick={() => fileInput.current?.click()} data-testid="files-upload">
                {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                Upload
              </Button>
              <input
                ref={fileInput}
                type="file"
                multiple
                className="hidden"
                data-testid="files-upload-input"
                onChange={(e) => {
                  if (e.target.files) void uploadFiles(cwd, e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
          ) : null}
        </div>

        <div ref={split} className="grid min-h-[420px] scroll-mt-4 lg:min-h-[520px] lg:grid-cols-[300px_minmax(0,1fr)]">
          <div
            className={cn(
              "min-w-0 bg-bg-2/60 p-2 lg:block lg:max-h-[75vh] lg:overflow-auto lg:border-r lg:border-line",
              docShown ? "hidden" : "block",
            )}
            data-testid="files-tree"
          >
            {dirError ? (
              <p className="p-3 text-[13px] text-block-fg" role="alert" data-testid="files-tree-error">
                {dirError}
              </p>
            ) : null}
            <Tree
              dir={ROOT}
              depth={0}
              dirs={dirs}
              open={open}
              busy={busyDirs}
              selected={selected}
              canWrite={canWrite}
              onToggle={toggleDir}
              onOpenFile={(p) =>
                guard(() => {
                  setEditing(false);
                  void openFile(p);
                })
              }
              onCopy={(p) => void copyPath(p)}
              onRename={(p) => setRenaming({ path: p, name: baseName(p) })}
              onDelete={(entry, path) => setDeleting({ ...entry, path })}
              downloadUrl={(p) => source.downloadUrl(p)}
            />
          </div>

          <div className={cn("min-w-0 flex-col lg:flex", docShown ? "flex" : "hidden")} data-testid="files-doc">
            {editing && isEditable(preview, canWrite) ? (
              <FileEditor
                // A reload after a conflict is a different file: everything the editor holds resets.
                key={editorEpoch}
                layout="pane"
                preview={preview}
                onSave={saveFile}
                onReload={() => void reloadForEdit()}
                onCancel={() => guard(() => setEditing(false))}
                onDirtyChange={setDirty}
                onBack={back}
              />
            ) : (
              <FilePreview
                preview={preview}
                downloadUrl={selected ? source.downloadUrl(selected) : null}
                loading={previewLoading}
                error={previewError}
                onEdit={isEditable(preview, canWrite) ? () => setEditing(true) : undefined}
                onBack={back}
              />
            )}
          </div>
        </div>
      </div>

      {canWrite ? (
        <p className="mt-2 text-[12.5px] text-ink-2" data-testid="files-drop-hint">
          Drop files anywhere on this panel to upload them into{" "}
          <span className="font-mono [overflow-wrap:anywhere]">{cwd ? `~/${cwd}` : "~"}</span>. Up to 100 MB each.
        </p>
      ) : (
        <p className="mt-2 text-[12.5px] text-ink-2" data-testid="files-readonly-hint">
          You can read and download these files. Changing them is for owners and admins.
        </p>
      )}

      <AlertDialog open={!!creating} onOpenChange={(o) => !o && !acting && setCreating(null)}>
        <AlertDialogContent data-testid="files-new-folder-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{creating === "file" ? "New file" : "New folder"}</AlertDialogTitle>
            <AlertDialogDescription>
              {creating === "file" ? "Creates an empty file and opens it for editing, in " : "Creates the folder in "}
              <span className="font-mono">{cwd ? `~/${cwd}` : "~"}</span>.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void createEntry()}
            placeholder={creating === "file" ? "notes.md" : "notes"}
            autoFocus
            disabled={acting}
            data-testid="files-new-folder-input"
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={acting}>Cancel</AlertDialogCancel>
            <Button onClick={() => void createEntry()} disabled={acting || !newName.trim()} data-testid="files-new-folder-submit">
              {acting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : creating === "file" ? (
                <FilePlus className="h-4 w-4" />
              ) : (
                <FolderPlus className="h-4 w-4" />
              )}
              Create
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={leaveAsk} onOpenChange={(o) => !o && setLeaveAsk(false)}>
        <AlertDialogContent data-testid="files-leave-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>
              {preview ? `Your changes to ${preview.name} are not saved to the box yet.` : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="files-leave-stay">Keep editing</AlertDialogCancel>
            <Button
              variant="destructive"
              onClick={() => {
                const run = pendingLeave.current;
                pendingLeave.current = null;
                setLeaveAsk(false);
                // Close the editor as well as forget the changes: leaving it open with the text
                // still in it but no longer counted as unsaved would disable Save on real edits.
                setDirty(false);
                setEditing(false);
                run?.();
              }}
              data-testid="files-leave-discard"
            >
              <Trash2 className="h-4 w-4" />
              Discard changes
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!renaming} onOpenChange={(o) => !o && !acting && setRenaming(null)}>
        <AlertDialogContent data-testid="files-rename-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Rename {renaming ? baseName(renaming.path) : ""}</AlertDialogTitle>
            <AlertDialogDescription>
              Only the name changes. It stays in{" "}
              <span className="font-mono">{renaming ? `~/${parentPath(renaming.path)}` : "~"}</span>.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={renaming?.name ?? ""}
            onChange={(e) => setRenaming((r) => (r ? { ...r, name: e.target.value } : r))}
            onKeyDown={(e) => e.key === "Enter" && void doRename()}
            autoFocus
            disabled={acting}
            data-testid="files-rename-input"
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={acting}>Cancel</AlertDialogCancel>
            <Button onClick={() => void doRename()} disabled={acting || !renaming?.name.trim()} data-testid="files-rename-submit">
              {acting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Pencil className="h-4 w-4" />}
              Rename
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && !acting && setDeleting(null)}>
        <AlertDialogContent data-testid="files-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting?.kind === "dir"
                ? "This deletes the folder and everything in it from the box. You can’t undo this."
                : "This deletes the file from the box. You can’t undo this."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={acting}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              className="disabled:opacity-50"
              onClick={() => void doDelete()}
              disabled={acting}
              data-testid="files-delete-submit"
            >
              {acting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

interface TreeProps {
  dir: string;
  depth: number;
  dirs: Record<string, DirState>;
  open: Set<string>;
  busy: Set<string>;
  selected: string | null;
  canWrite: boolean;
  onToggle: (path: string) => void;
  onOpenFile: (path: string) => void;
  onCopy: (path: string) => void;
  onRename: (path: string) => void;
  onDelete: (entry: FileEntry, path: string) => void;
  downloadUrl: (path: string) => string;
}

function Tree(props: TreeProps) {
  const { dir, depth, dirs, open, busy } = props;
  const state = dirs[dir];

  const indent = { paddingLeft: 10 + depth * 16 };

  if (!state) {
    return busy.has(dir) ? (
      <div className="flex h-8 items-center gap-2 text-[12.5px] text-ink-2" style={indent}>
        <Loader2 className="h-3 w-3 animate-spin" />
        Reading…
      </div>
    ) : null;
  }

  if (state.entries.length === 0) {
    return (
      <div className="flex h-8 items-center text-[12.5px] text-ink-2" style={{ paddingLeft: 30 + depth * 16 }} data-testid="files-empty-dir">
        This folder is empty.
      </div>
    );
  }

  return (
    <>
      {state.entries.map((entry) => {
        const path = joinPath(dir, entry.name);
        const isDir = entry.kind === "dir" && !entry.blocked;
        const expanded = open.has(path);
        const on = props.selected === path;
        return (
          <div key={path}>
            <div
              className={cn(
                "group flex items-center rounded-lg pr-1",
                on ? "bg-surface shadow-sm ring-1 ring-line" : "hover:bg-line/50",
              )}
              data-testid="files-entry"
              data-path={path}
            >
              <button
                type="button"
                onClick={() => (isDir ? props.onToggle(path) : entry.blocked ? undefined : props.onOpenFile(path))}
                disabled={entry.blocked}
                aria-expanded={isDir ? expanded : undefined}
                aria-current={on ? "true" : undefined}
                title={entry.blocked ? "A link to a place outside the agent’s home. It can’t be opened." : undefined}
                className="flex h-8 min-w-0 flex-1 items-center gap-[7px] rounded-lg pr-1 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed"
                style={indent}
                data-testid={isDir ? "files-dir" : "files-file"}
              >
                {isDir ? (
                  <ChevronRight
                    className={cn("h-[13px] w-[13px] shrink-0 text-ink-2 transition-transform", expanded && "rotate-90")}
                    aria-hidden
                  />
                ) : (
                  <span className="w-[13px] shrink-0" />
                )}
                <FileTypeIcon name={entry.name} dir={isDir} open={expanded} blocked={entry.blocked} />
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    entry.blocked ? "text-ink-2 line-through" : "text-ink",
                    on && "font-semibold",
                  )}
                >
                  {entry.name}
                </span>
                {!isDir && !entry.blocked ? (
                  <span className="shrink-0 pl-2 text-[11.5px] text-ink-2 tabular-nums">{formatBytes(entry.size)}</span>
                ) : null}
                {entry.blocked ? (
                  <span className="shrink-0 rounded-full border border-ask-border bg-ask-soft px-1.5 py-px text-[11px] font-medium text-ask-fg">
                    Outside
                  </span>
                ) : null}
              </button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="shrink-0 rounded-md p-1 text-ink-2 opacity-0 outline-none hover:bg-bg-2 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-brand group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
                    aria-label={`Actions for ${entry.name}`}
                    data-testid="files-entry-menu"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuItem onSelect={() => props.onCopy(path)} data-testid="files-copy-path">
                    <Copy className="h-3.5 w-3.5" />
                    Copy path
                  </DropdownMenuItem>
                  {!isDir && !entry.blocked ? (
                    <DropdownMenuItem asChild data-testid="files-entry-download">
                      <a href={props.downloadUrl(path)} download={entry.name}>
                        <Download className="h-3.5 w-3.5" />
                        Download
                      </a>
                    </DropdownMenuItem>
                  ) : null}
                  {props.canWrite ? (
                    <>
                      <DropdownMenuItem onSelect={() => props.onRename(path)} data-testid="files-entry-rename">
                        <Pencil className="h-3.5 w-3.5" />
                        Rename
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => props.onDelete(entry, path)}
                        data-testid="files-entry-delete"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {isDir && expanded ? <Tree {...props} dir={path} depth={depth + 1} /> : null}
          </div>
        );
      })}
      {state.truncated ? (
        <div className="flex h-8 items-center text-[12.5px] text-ink-2" style={{ paddingLeft: 30 + depth * 16 }} data-testid="files-truncated">
          Showing the first 5,000 items.
        </div>
      ) : null}
    </>
  );
}
