import { isMd } from "@/lib/mobile";
import { atom } from "nanostores";

/** Which pane the workbench shows. The workbench components that defined it are gone. */
export type WorkbenchViewType = "code" | "diff" | "preview";

// If the LLM is streaming, all edits are blocked:
export const isStreaming = globalThis.__WORKBENCH_STORE?.isStreaming || atom<boolean>(false);

// Show the spinner that hides all the page:
export const isProjectLoading = globalThis.__WORKBENCH_STORE?.isProjectLoading || atom<boolean>(true);
export const isPlanLimitReached = globalThis.__WORKBENCH_STORE?.isPlanLimitReached || atom<boolean>(false);
export const plan = globalThis.__WORKBENCH_STORE?.plan || atom<string | undefined>(undefined);
export const isTrialing = globalThis.__WORKBENCH_STORE?.isTrialing || atom<boolean>(false);

// UI:
export const currentView = globalThis.__WORKBENCH_STORE?.currentView || atom<WorkbenchViewType>("preview");
export const showWorkbench = globalThis.__WORKBENCH_STORE?.showWorkbench || atom<boolean>(false);
export const showTerminal = globalThis.__WORKBENCH_STORE?.showTerminal || atom<boolean>(false);
export const showChat = globalThis.__WORKBENCH_STORE?.showChat || atom<boolean>(true);
export const title = globalThis.__WORKBENCH_STORE?.title || atom<string>("");
export const chatPanelWidth = globalThis.__WORKBENCH_STORE?.chatPanelWidth || atom<number>(0);

export const workspaceId = globalThis.__WORKBENCH_STORE?.workspaceId || atom<string | undefined>(undefined);
export const projectId = globalThis.__WORKBENCH_STORE?.projectId || atom<string | undefined>(undefined);
export const isShared = globalThis.__WORKBENCH_STORE?.isShared || atom<boolean>(false);
export const password = globalThis.__WORKBENCH_STORE?.password || atom<string | undefined>(undefined);

// Toggle the workbench visibility
export function toggleWorkbench() {
  const newValue = !showWorkbench.get();
  if (!isMd() && newValue) {
    // On mobile, hide chat when showing workbench
    showChat.set(false);
  }
  showWorkbench.set(newValue);
}

export function toggleChat() {
  const newValue = !showChat.get();
  if (!isMd() && newValue) {
    // On mobile, hide workbench when showing chat
    showWorkbench.set(false);
  }
  showChat.set(newValue);
}

export function toggleTerminal() {
  showTerminal.set(!showTerminal.get());
}

export function makeTerminalVisible() {
  currentView.set("code");
  showTerminal.set(true);
  showWorkbench.set(true);
}

export function makeCodeVisible() {
  currentView.set("code");
  showWorkbench.set(true);
}

export function setTitle(newTitle: string) {
  title.set(newTitle);
}

export function setProjectLoading(loading: boolean) {
  isProjectLoading.set(loading);
}

// HMR setup
declare global {
  var __WORKBENCH_STORE: any;
}

globalThis.__WORKBENCH_STORE = {
  isProjectLoading,
  isPlanLimitReached,
  plan,
  isTrialing,
  workspaceId,
  projectId,
  isShared,
  password,
  currentView,
  showWorkbench,
  showTerminal,
  showChat,
  title,
  chatPanelWidth,
};
