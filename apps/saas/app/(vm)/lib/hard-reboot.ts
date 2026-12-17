/**
 * Box statuses in which Hard reboot is refused, and why. Shared by the server check
 * (`hard-reboot.server.ts`) and the pages that grey the menu item out.
 */
export const HARD_REBOOT_REFUSED: Record<string, string> = {
  creating: "This box is still being set up. Rebooting now would stop its setup halfway.",
  initializing: "This box is still being set up. Rebooting now would stop its setup halfway.",
  deleting: "This box is being deleted.",
  resizing: "This box is being resized. Wait for that to finish.",
  off: "The server is powered off. Start it instead.",
};

export function canHardReboot(status: string): boolean {
  return !(status in HARD_REBOOT_REFUSED);
}
