import { z } from "zod";
import { authedProcedure } from "@/lib/orpc";
import { meetingsInstructionsInput, meetingsPolicyInput, meetingsVmInput } from "./meetings.schema";
import { changeMeetings, getMeetings, meetingsStatus, openMeetings } from "./meetings.server";
const actor = (s: { userId: string; memberRole?: string | null }) => ({
  userId: s.userId,
  memberRole: s.memberRole ?? "",
});
export const meetingsRouter = {
  get: authedProcedure
    .input(meetingsVmInput)
    .handler(({ input, context }) =>
      getMeetings(
        context.session.organizationId,
        actor(context.session),
        input.vmId,
      ),
    ),
  change: authedProcedure
    .input(
      meetingsVmInput
        .extend({
          action: z.enum(["save", "confirm", "cancel", "retry"]),
          policy: meetingsPolicyInput.optional(),
          code: z.string().max(20).optional(),
          // New meeting instructions with a save; the firewall asks for a code before the agent writes them.
          instructions: meetingsInstructionsInput.optional(),
        })
        .strict(),
    )
    .handler(({ input, context }) =>
      changeMeetings(
        context.session.organizationId,
        actor(context.session),
        input,
      ),
    ),
  /** Where a change is, with no live call to the agent: for a client polling while a code is out. */
  status: authedProcedure
    .input(meetingsVmInput)
    .handler(({ input, context }) => meetingsStatus(context.session.organizationId, input.vmId)),
  open: authedProcedure
    .input(meetingsVmInput)
    .handler(({ input, context }) =>
      openMeetings(
        context.session.organizationId,
        { ...actor(context.session), email: context.user.email },
        input.vmId,
      ),
    ),
};
