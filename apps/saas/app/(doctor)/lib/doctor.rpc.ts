import { authedProcedure } from "@/lib/orpc";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import {
  doctorConfirmSchema,
  doctorSessionSchema,
  doctorStartSchema,
  doctorVmSchema,
} from "./doctor.schema";
import {
  doctorSessionFor,
  requireDoctorActor,
  runDoctorCommand,
  runDoctorStatus,
  runDoctorGet,
  runDoctorModels,
  runDoctorStart,
  runDoctorStartOnFirewall,
} from "./doctor.server";
const actor = (s: { userId: string; memberRole?: string | null }) => ({
  userId: s.userId,
  memberRole: s.memberRole ?? "",
});
export const doctorRouter = {
  terminal: authedProcedure
    .input(doctorSessionSchema)
    .handler(async ({ input, context }) => {
      const who = actor(context.session);
      requireDoctorActor(who, true);
      const session = await doctorSessionFor(
        context.session.organizationId,
        input.sessionId,
      );
      if (
        session.state !== "running" ||
        !session.endsAt ||
        session.endsAt.getTime() <= Date.now()
      )
        throw new ORPCError("BAD_REQUEST", {
          message: "Open a running Doctor session first.",
        });
      const box = await db.query.vm.findFirst({
        where: and(
          eq(vm.id, session.vmId),
          eq(vm.organizationId, context.session.organizationId),
        ),
      });
      if (!box) throw new ORPCError("NOT_FOUND");
      return openLink(
        box,
        { userId: who.userId, email: null, canWrite: true },
        "doctor",
        new Date(),
        session.id,
      );
    }),
  chat: authedProcedure
    .input(doctorSessionSchema)
    .handler(async ({ input, context }) => {
      const who = actor(context.session);
      requireDoctorActor(who);
      const session = await doctorSessionFor(
        context.session.organizationId,
        input.sessionId,
      );
      const box = await db.query.vm.findFirst({
        where: and(
          eq(vm.id, session.vmId),
          eq(vm.organizationId, context.session.organizationId),
        ),
      });
      if (!box) throw new ORPCError("NOT_FOUND");
      return openLink(
        box,
        { userId: who.userId, email: null, canWrite: ["owner", "admin"].includes(who.memberRole) },
        "doctor-chat",
        new Date(),
        session.id,
      );
    }),
  get: authedProcedure
    .input(doctorVmSchema)
    .handler(({ input, context }) =>
      runDoctorGet(
        context.session.organizationId,
        actor(context.session),
        input.vmId,
      ),
    ),
  /** The model lists from the agents' own catalogs, fetched once by the page after it renders. */
  models: authedProcedure
    .input(doctorVmSchema)
    .handler(({ input, context }) =>
      runDoctorModels(
        context.session.organizationId,
        actor(context.session),
        input.vmId,
      ),
    ),
  /** The firewall's own start page (docs/plans/doctor-rescue.md): pick the agent and describe the problem there. */
  startOnFirewall: authedProcedure
    .input(doctorVmSchema.partial().optional())
    .handler(({ input, context }) =>
      runDoctorStartOnFirewall(
        context.session.organizationId,
        { ...actor(context.session), email: context.user.email ?? null },
        input?.vmId,
      ),
    ),
  start: authedProcedure
    .input(doctorStartSchema)
    .handler(({ input, context }) =>
      runDoctorStart(
        context.session.organizationId,
        actor(context.session),
        input,
      ),
    ),
  confirm: authedProcedure
    .input(doctorConfirmSchema)
    .handler(({ input, context }) =>
      runDoctorCommand(
        context.session.organizationId,
        actor(context.session),
        input.sessionId,
        "confirm",
        { code: input.code },
      ),
    ),
  stop: authedProcedure
    .input(doctorSessionSchema)
    .handler(({ input, context }) =>
      runDoctorCommand(
        context.session.organizationId,
        actor(context.session),
        input.sessionId,
        "stop",
      ),
    ),
  status: authedProcedure
    .input(doctorSessionSchema)
    .handler(({ input, context }) =>
      runDoctorStatus(
        context.session.organizationId,
        actor(context.session),
        input.sessionId,
      ),
    ),
};
