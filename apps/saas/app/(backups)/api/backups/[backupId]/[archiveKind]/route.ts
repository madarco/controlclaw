import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { getSession } from "@/lib/auth";
import { ARCHIVE_KINDS } from "@/app/(backups)/lib/backups.schema";
import { downloadArchive } from "@/app/(backups)/lib/backups.server";

/**
 * `GET /api/backups/<backupId>/<archiveKind>` — the encrypted archive, as a file that can be
 * opened with nothing but a recovery key.
 *
 * A route rather than the presigned URL it used to be, because the file is now assembled: a small
 * JSON prelude carrying the stream header, the manifest hash and the sealed data keys, then the
 * object's bytes verbatim. See `downloadArchive` for why, and
 * `@controlclaw/backup-envelope`'s `archive-file.ts` for the format.
 *
 * `?key-material=1` hands out the prelude on its own, for an archive downloaded before this
 * existed: `npx @controlclaw/recover --header-file` takes it.
 *
 * It is a normal session route — the browser follows the link with its cookies — and the permission
 * check is the same `manageBackups` the download RPC has always had. What it streams is ciphertext
 * either way.
 */

const paramsSchema = z.object({
  backupId: z.string().min(1).max(64),
  archiveKind: z.enum([...ARCHIVE_KINDS, "firewall"]),
});

export async function GET(request: Request, { params }: { params: Promise<{ backupId: string; archiveKind: string }> }) {
  let session;
  try {
    session = await getSession();
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const parsed = paramsSchema.safeParse(await params);
  if (!parsed.success) return Response.json({ error: "That is not an archive of a backup." }, { status: 400 });

  try {
    return await downloadArchive(
      session.organizationId,
      { userId: session.userId, memberRole: session.memberRole ?? "" },
      parsed.data.backupId,
      parsed.data.archiveKind,
      { onlyKeyMaterial: new URL(request.url).searchParams.get("key-material") === "1" },
    );
  } catch (error) {
    if (error instanceof ORPCError) {
      const status = error.code === "NOT_FOUND" ? 404 : error.code === "FORBIDDEN" ? 403 : 400;
      return Response.json({ error: error.message }, { status });
    }
    // Never the cause: it carries a presigned URL, which is a bearer token for the ciphertext.
    console.error("[backups] an archive could not be served", { backupId: parsed.data.backupId, error });
    return Response.json({ error: "That archive could not be downloaded." }, { status: 500 });
  }
}
