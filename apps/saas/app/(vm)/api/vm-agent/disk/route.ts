import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { eq } from "drizzle-orm";
import { createPublicKey, verify } from "node:crypto";
import { diskReportReply, recordDiskReport, recordDiskOpens, type DiskOpen, type DiskReport } from "@/app/(vm)/lib/disk-encryption";
import { retryOnTransientPgError, transientPgError } from "@/lib/db/retry";

/**
 * The one channel a box uses to talk about its encrypted disk, in both directions
 * (`docs/plans/disk-encryption.md`). The box posts what it can see; the reply tells it which partners
 * should be able to open it.
 *
 * **Why this is not the vm-agent's authenticated surface.** A locked box has no keys: `KEYS_DIR` is
 * inside the container, so `vm_private_key.pem` is unreadable in exactly the state this endpoint exists
 * to report. So `cc-secure-daemon` signs with its **unlock identity** — an Ed25519 key on the box's
 * plain root, TOFU-registered here on first sight, the same shape as the box keypair
 * (`register/route.ts`).
 *
 * That key is on an unencrypted disk, and that is proportionate rather than sloppy, because of what
 * this endpoint can and cannot do:
 *
 *  - it carries **nothing secret**. The sealed blob is ciphertext only the owner's recovery key opens;
 *    a thumbprint and a lock state are public facts about a box.
 *  - it **grants nothing**. The reply is a partner list the control plane already knows, and a box
 *    cannot be talked into opening its disk by anything here — only a partner's tang or the owner's
 *    recovery key does that, neither of which this endpoint touches.
 *  - the worst a forged report achieves is lying about whether a box is locked, which shows up as a
 *    box whose console state disagrees with itself.
 *
 * Whereas requiring a key from inside the container would mean a locked box could never say it was
 * locked — which is the one thing it has to be able to say.
 */
export async function POST(request: Request) {
  let body: {
    vm_id?: string;
    identity_public_key?: string;
    identity_fingerprint?: string;
    signature?: string;
    /** The same bytes, signed with the box's real key. Required to REGISTER an identity. */
    vm_signature?: string;
    report?: DiskReport;
    /** Tang requests this box answered or refused since it last reported. */
    opens?: DiskOpen[];
  };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { vm_id: vmId, identity_public_key: identityPem, signature, report } = body;
  if (!vmId || !identityPem || !signature || !report) {
    return Response.json({ error: "vm_id, identity_public_key, signature and report required" }, { status: 400 });
  }
  if (!identityPem.includes("BEGIN PUBLIC KEY")) {
    return Response.json({ error: "identity_public_key must be an SPKI PEM" }, { status: 400 });
  }

  const vmRow = await db.query.vm.findFirst({ where: eq(vm.id, vmId) });
  // Same as register: a bad id and a bad key look alike, so nothing here confirms an id exists.
  if (!vmRow) {
    console.warn("[disk] report for an unknown vm", { vmId });
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  // A box the console did not create has no disk of ours to report on (docs/plans/byoc.md): it is
  // refused like an unknown one, confirmed or not, and registers no unlock identity.
  if (vmRow.provider === "adopted") return Response.json({ error: "Unauthorized" }, { status: 401 });

  // Pinned, and a box that has registered an identity may not quietly swap it: that would be the way
  // to make one box speak for another.
  if (vmRow.diskUnlockIdentity && vmRow.diskUnlockIdentity.trim() !== identityPem.trim()) {
    return Response.json({ error: "this box already registered a different unlock identity" }, { status: 409 });
  }

  // The signature covers the report AND the audit lines, so a replayed body cannot be re-pointed at
  // another box and nobody who can reach this route can write lines into an owner's Activity page.
  const signed = `${vmId}|${JSON.stringify(report)}|${JSON.stringify(body.opens ?? [])}`;
  let ok = false;
  try {
    ok = verify(null, Buffer.from(signed, "utf8"), createPublicKey(identityPem), Buffer.from(signature, "base64"));
  } catch {
    ok = false;
  }
  if (!ok) {
    console.warn("[disk] the identity signature did not verify", { vmId });
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // **Registering** an identity is not trust-on-first-use, and must not be.
  //
  // The unlock identity lives on the box's PLAIN root, so the box can use it while its disk is shut.
  // That is fine for *using* it — but if the first caller to present one were simply believed, anyone
  // who learned a vm_id could register a key of their own before the box did, and the real box would
  // then be refused forever with a 409. The owner's console would never be able to unlock that box
  // again: a denial of service against the one path that exists for when everything else is down.
  //
  // So the first report has to be signed by the box's REAL key as well. A box registers while its
  // container is open — at provisioning, right after it is created — so it has that key to hand; from
  // then on the pinned identity carries it alone, which is what lets a LOCKED box still report.
  if (!vmRow.diskUnlockIdentity) {
    if (!vmRow.vmPublicKey || !body.vm_signature) {
      // Logged, because this is the one refusal a HEALTHY box can hit: it reports as soon as its
      // container is open, which on a first provision is before the box has registered its own
      // keypair. It retries every minute and settles by itself — but a box stuck here for longer
      // than a provision takes is a real fault, and silence made that indistinguishable.
      console.warn("[disk] cannot register an unlock identity yet", {
        vmId,
        hasBoxKey: !!vmRow.vmPublicKey,
        boxSigned: !!body.vm_signature,
      });
      return Response.json(
        { error: "an unlock identity can only be registered by a box that can sign with its own key" },
        { status: 401 },
      );
    }
    let boxSigned = false;
    try {
      boxSigned = verify(null, Buffer.from(signed, "utf8"), createPublicKey(vmRow.vmPublicKey), Buffer.from(body.vm_signature, "base64"));
    } catch {
      boxSigned = false;
    }
    if (!boxSigned) {
      console.warn("[disk] the box-key signature did not verify", { vmId });
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  // The detection backstop the security claim leans on. Every disk open — and every refusal — becomes
  // a line on the owner's Activity page, because "a clone can catch a window in which your own box
  // will open it" is only an acceptable residual if you can see it happen.
  //
  // Both writes are retried once on a deadlock (Sentry 7858671138, 2026-11-20: two boxes' updates of
  // `vm` deadlocked in the same second). Both are safe to run twice: the opens are deduped, and the
  // update sets the same values under the same identity check. If the second try fails too, the box
  // gets a 503. `cc-secure-daemon` treats any non-2xx reply as "no answer this beat": it leaves its
  // keyslots alone, keeps its audit cursor so the opens are sent again, and reports on its next beat.
  let recorded: boolean;
  try {
    if (Array.isArray(body.opens) && body.opens.length > 0) {
      const opens = body.opens.slice(0, 200);
      await retryOnTransientPgError("disk", () => recordDiskOpens(vmRow, opens));
    }
    recorded = await retryOnTransientPgError("disk", () =>
      recordDiskReport(vmId, {
        ...report,
        unlockIdentity: identityPem,
        unlockFingerprint: body.identity_fingerprint ?? null,
      }, { publicKey: vmRow.vmPublicKey, unlockIdentity: vmRow.diskUnlockIdentity }),
    );
  } catch (error) {
    const pg = transientPgError(error);
    if (!pg) throw new Error("Failed to record the disk report", { cause: error });
    // The code and Postgres's DETAIL (which processes waited for which locks), never the query or
    // its parameters: those carry the box's sealed recovery blob and its public keys.
    console.warn("[disk] report not recorded after a retry", { vmId, code: pg.code, detail: pg.detail });
    return Response.json({ error: "Busy, report again" }, { status: 503 });
  }
  if (!recorded) return Response.json({ error: "Unauthorized" }, { status: 401 });

  // What this box should be able to be opened by, and when to come back for the list. The box binds
  // one keyslot per entry and unbinds anything else — which is how a deleted agent stops being able
  // to open the firewall's disk.
  //
  // `nextReportMs` is what keeps a NEW agent from being turned away by its own firewall: the
  // firewall comes back every five seconds while anything in the organization is new, instead of
  // once a minute. An older box ignores the field and keeps its own beat, so this is safe to ship
  // before the box side of it (T-95).
  const { partners, nextReportMs } = await diskReportReply({
    id: vmRow.id,
    organizationId: vmRow.organizationId,
    role: vmRow.role,
  });

  return Response.json({ ok: true, partners, nextReportMs });
}
