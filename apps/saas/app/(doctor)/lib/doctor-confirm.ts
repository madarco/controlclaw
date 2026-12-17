"use client";

import { orpc } from "@/lib/orpc.client";
import type { DoctorSessionView } from "./doctor.schema";

/**
 * The code step of a Doctor session, shared by the Doctor tab and Ask Doctor on a finding: send the
 * code, then read the session every two seconds until the firewall says it runs (resolves), refused
 * the code (throws with the attempts left) or ended it (throws its reason). `onSession` gets each
 * read, so the page shows the attempts left as they change.
 */
export async function confirmDoctorCode(session: { id: string; attemptsLeft: number | null }, code: string, onSession?: (s: DoctorSessionView) => void): Promise<DoctorSessionView> {
  await orpc.doctor.confirm({ sessionId: session.id, code });
  for (let i = 0; i < 65; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const result = await orpc.doctor.status({ sessionId: session.id });
    onSession?.(result.session);
    if (result.session.state === "running") return result.session;
    if (result.session.state !== "proposed") throw new Error(result.session.endReason || "Doctor didn’t start.");
    if (result.session.attemptsLeft !== session.attemptsLeft)
      throw new Error(`That code was not accepted. ${result.session.attemptsLeft} ${result.session.attemptsLeft === 1 ? "attempt" : "attempts"} left.`);
  }
  throw new Error("Your firewall didn’t answer. Check it on the Firewall page, then try again.");
}
