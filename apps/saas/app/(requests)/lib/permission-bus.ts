import "server-only";
import { EventEmitter } from "node:events";

// In-process pub/sub for permission-request changes: the instant path for tabs served by the
// same Node process. Across Vercel instances it does not reach; the SSE route in
// api/stream/route.ts also polls the table so nothing is missed, only delayed by a poll interval.

export type PermissionBusMessage =
  | { type: "created"; id: string }
  | { type: "resolved"; id: string; status: "approved" | "denied" | "expired" | "applied" | "failed" };

class PermissionBus extends EventEmitter {
  publish(orgId: string, msg: PermissionBusMessage) {
    this.emit(orgId, msg);
  }
  subscribe(orgId: string, fn: (m: PermissionBusMessage) => void) {
    this.on(orgId, fn);
    return () => this.off(orgId, fn);
  }
}

const g = globalThis as unknown as { __permBus?: PermissionBus };
export const permissionBus = (g.__permBus ??= new PermissionBus());
permissionBus.setMaxListeners(0);
