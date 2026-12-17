import { z } from "zod";

export const memberRoleSchema = z.enum(["owner", "admin", "member"]);

export const inviteMemberSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  role: memberRoleSchema,
  /** Optional: the invited member lands in the organization's first team when left empty. */
  teamIds: z.array(z.string()).default([]),
});
export type InviteMemberInput = z.infer<typeof inviteMemberSchema>;

export const updateMemberRoleSchema = z.object({
  memberId: z.string().min(1),
  role: memberRoleSchema,
});

export const removeMemberSchema = z.object({
  memberId: z.string().min(1),
});

export const invitationIdSchema = z.object({
  invitationId: z.string().min(1),
});

/** Accepting: the invitation and the key from its link (`acceptInvitation`). */
export const acceptInvitationSchema = z.object({
  invitationId: z.string().min(1),
  key: z.string().max(200).optional(),
});

export const listInvitationsSchema = z.object({
  status: z.enum(["pending", "accepted", "cancelled", "expired", "all"]).default("pending"),
});

export type OrgMemberListItem = {
  id: string;
  userId: string;
  role: string;
  createdAt: string;
  isSelf: boolean;
  /** Whether the caller may change this member's role / remove them. */
  canManage: boolean;
  user: { id: string; name: string; email: string; image: string | null } | null;
  teams: { id: string; name: string }[];
};

export type InvitationListItem = {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  teamName: string | null;
  inviterName: string | null;
  inviterEmail: string | null;
};
