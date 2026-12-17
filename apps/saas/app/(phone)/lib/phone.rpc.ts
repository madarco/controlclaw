import { authedProcedure } from "@/lib/orpc";
import { phoneInput, phoneChangeId, phoneConfirm } from "./phone.schema";
import {
  getPhone,
  changePhone,
  getPhoneChange,
  answerPhone,
  openPhoneHistory,
} from "./phone.server";
import { z } from "zod";
export const phoneRouter = {
  get: authedProcedure.handler(({ context: { session } }) =>
    getPhone(session.organizationId),
  ),
  change: authedProcedure
    .input(phoneInput)
    .handler(({ context: { session }, input }) =>
      changePhone(
        session.organizationId,
        { userId: session.userId, role: session.memberRole },
        input,
      ),
    ),
  getChange: authedProcedure
    .input(phoneChangeId)
    .handler(({ context: { session }, input }) =>
      getPhoneChange(session.organizationId, input.changeId),
    ),
  confirm: authedProcedure
    .input(phoneConfirm)
    .handler(({ context: { session }, input }) =>
      answerPhone(
        session.organizationId,
        { userId: session.userId, role: session.memberRole },
        input.changeId,
        input.code,
      ),
    ),
  openHistory: authedProcedure
    .input(z.object({ vmId: z.string().min(1).max(100) }))
    .handler(({ context, input }) =>
      openPhoneHistory(
        context.session.organizationId,
        { userId: context.session.userId, role: context.session.memberRole, email: context.user.email ?? null },
        input.vmId,
      ),
    ),
  cancel: authedProcedure
    .input(phoneChangeId)
    .handler(({ context: { session }, input }) =>
      answerPhone(
        session.organizationId,
        { userId: session.userId, role: session.memberRole },
        input.changeId,
      ),
    ),
};
