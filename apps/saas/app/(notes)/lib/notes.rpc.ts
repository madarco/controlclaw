import { authedProcedure } from "@/lib/orpc";
import { setSkillDefault } from "@/app/(skills)/lib/skill-installs.server";
import { checkNotesInputSchema, notesInputSchema, saveNotesInputSchema, uploadNotesInputSchema } from "./org-notes.schema";
import { checkNotes, deleteOrgNotes, getOrgNotes, listOrgNotes, readNotesUpload, saveOrgNotes } from "./org-notes.server";
import { z } from "zod";

/**
 * Shared notes. Every member reads the sets; `check`, `upload`, `save`, `delete` and `setDefault`
 * are for owners and admins, and answer FORBIDDEN to anyone else. `check` and `upload` store nothing.
 */
export const notesRouter = {
  list: authedProcedure.handler(async ({ context }) => listOrgNotes(context.session.organizationId)),
  get: authedProcedure.input(notesInputSchema).handler(async ({ input, context }) => getOrgNotes(context.session.organizationId, input.id)),
  check: authedProcedure.input(checkNotesInputSchema).handler(async ({ input, context }) => checkNotes(context.session, input)),
  upload: authedProcedure.input(uploadNotesInputSchema).handler(async ({ input, context }) => readNotesUpload(context.session, input)),
  save: authedProcedure.input(saveNotesInputSchema).handler(async ({ input, context }) => saveOrgNotes(context.session, input)),
  delete: authedProcedure.input(notesInputSchema).handler(async ({ input, context }) => deleteOrgNotes(context.session, input.id)),
  /** Put a set on the list every new agent starts with, or take it off. Running agents are not touched. */
  setDefault: authedProcedure.input(notesInputSchema.extend({ on: z.boolean() })).handler(async ({ input, context }) => setSkillDefault(context.session, input)),
};
