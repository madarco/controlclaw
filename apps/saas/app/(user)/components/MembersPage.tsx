"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2, Pencil, Send, Trash2, UserPlus, XCircle } from "lucide-react";
import { toast } from "sonner";
import { DataTable, DataTableColumn, DataTableAction } from "@/components/ui/data-table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { useSession, hasPermission, getAssignableRoles, getRoleDisplayName, getRoleDescription, type MemberRole } from "@/lib/auth.client";
import { orpc } from "@/lib/orpc.client";
import type { InvitationListItem, OrgMemberListItem } from "@/app/(iam)/lib/members.schema";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { initialsFrom, personLabel } from "@/lib/person-name";
import { Chip } from "@/app/(dashboard)/components/console-ui";
import { invitationSentLine } from "../lib/invitation-words";

const ROLE_BADGE: Record<string, "default" | "secondary" | "outline"> = {
  owner: "default",
  admin: "secondary",
  member: "outline",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function MembersPage() {
  const { data: session, isPending: sessionLoading } = useSession();
  const [members, setMembers] = useState<OrgMemberListItem[]>([]);
  const [invitations, setInvitations] = useState<InvitationListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busyInvitation, setBusyInvitation] = useState<string | null>(null);
  const [roleFilter, setRoleFilter] = useState<string>("all");

  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [memberToEdit, setMemberToEdit] = useState<OrgMemberListItem | null>(null);
  const [memberToDelete, setMemberToDelete] = useState<OrgMemberListItem | null>(null);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<MemberRole>("member");
  const [editRole, setEditRole] = useState<MemberRole>("member");

  const memberRole = session?.memberRole ?? null;
  const canInviteMembers = memberRole ? hasPermission(memberRole, "inviteMembers") : false;
  const canEditMemberRole = memberRole ? hasPermission(memberRole, "editMemberRole") : false;
  const canRemoveMember = memberRole ? hasPermission(memberRole, "removeMember") : false;
  const assignableRoles = memberRole ? getAssignableRoles(memberRole) : [];

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const [memberRows, invitationRows] = await Promise.all([
        orpc.members.list(),
        orpc.members.listInvitations({ status: "pending" }),
      ]);
      setMembers(memberRows);
      setInvitations(invitationRows);
    } catch (error) {
      console.error("Error loading members:", error);
      toast.error("Couldn’t load members. Refresh the page to try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!sessionLoading) {
      fetchData();
    }
  }, [fetchData, sessionLoading]);

  const filteredMembers = members.filter((m) => roleFilter === "all" || m.role === roleFilter);

  const handleInvite = async () => {
    if (!inviteEmail.trim()) {
      toast.error("Enter an email address to send the invitation.");
      return;
    }
    try {
      setSaving(true);
      const sent = await orpc.members.invite({ email: inviteEmail.trim(), role: inviteRole, teamIds: [] });
      toast.success(invitationSentLine(inviteEmail.trim(), sent.delivery));
      setInviteDialogOpen(false);
      setInviteEmail("");
      setInviteRole("member");
      fetchData();
    } catch (error) {
      toast.error(errorMessage(error, "Couldn’t send the invitation"));
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateMember = async () => {
    if (!memberToEdit) return;
    try {
      setSaving(true);
      await orpc.members.updateRole({ memberId: memberToEdit.id, role: editRole });
      toast.success("Role updated");
      setEditDialogOpen(false);
      setMemberToEdit(null);
      fetchData();
    } catch (error) {
      toast.error(errorMessage(error, "Couldn’t update the member"));
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveMember = async () => {
    if (!memberToDelete) return;
    try {
      setDeleting(true);
      await orpc.members.remove({ memberId: memberToDelete.id });
      toast.success("Member removed");
      setDeleteDialogOpen(false);
      setMemberToDelete(null);
      fetchData();
    } catch (error) {
      toast.error(errorMessage(error, "Couldn’t remove the member"));
    } finally {
      setDeleting(false);
    }
  };

  const handleResend = async (invitation: InvitationListItem) => {
    try {
      setBusyInvitation(invitation.id);
      const sent = await orpc.members.resendInvitation({ invitationId: invitation.id });
      toast.success(invitationSentLine(invitation.email, sent.delivery, { again: true }));
      fetchData();
    } catch (error) {
      toast.error(errorMessage(error, "Couldn’t resend the invitation"));
    } finally {
      setBusyInvitation(null);
    }
  };

  const handleRevoke = async (invitation: InvitationListItem) => {
    try {
      setBusyInvitation(invitation.id);
      await orpc.members.revokeInvitation({ invitationId: invitation.id });
      toast.success("Invitation revoked");
      fetchData();
    } catch (error) {
      toast.error(errorMessage(error, "Couldn’t revoke the invitation"));
    } finally {
      setBusyInvitation(null);
    }
  };

  const openEditDialog = (m: OrgMemberListItem) => {
    setMemberToEdit(m);
    setEditRole(m.role as MemberRole);
    setEditDialogOpen(true);
  };

  const openDeleteDialog = (m: OrgMemberListItem) => {
    setMemberToDelete(m);
    setDeleteDialogOpen(true);
  };

  const columns: DataTableColumn<OrgMemberListItem>[] = [
    {
      id: "user",
      header: "Member",
      cell: (m) => (
        <div className="flex items-center gap-3">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-brand-soft text-[11.5px] font-semibold text-brand-soft-fg">
            {initialsFrom(m.user?.name, m.user?.email)}
          </span>
          <div className="min-w-0">
            <div className="truncate text-[13.5px] font-semibold text-ink">
              {personLabel(m.user?.name, m.user?.email, "Unknown")}
              {m.isSelf ? <span className="font-normal text-ink-2"> (you)</span> : null}
            </div>
            <div className="truncate text-[12.5px] text-ink-2">{m.user?.email}</div>
          </div>
        </div>
      ),
    },
    {
      id: "role",
      header: "Role",
      cell: (m) => (
        <Badge variant={ROLE_BADGE[m.role] ?? "outline"} data-testid={`member-role-${m.id}`}>
          {getRoleDisplayName(m.role as MemberRole)}
        </Badge>
      ),
    },
    {
      id: "teams",
      header: "Teams",
      cell: (m) => (
        <div className="flex flex-wrap gap-1">
          {m.teams.length > 0 ? (
            m.teams.map((team) => (
              <Chip key={team.id}>{team.name}</Chip>
            ))
          ) : (
            <span className="text-[12.5px] text-ink-2">No teams</span>
          )}
        </div>
      ),
    },
  ];

  const getActions = (m: OrgMemberListItem): DataTableAction<OrgMemberListItem>[] => {
    const actionsList: DataTableAction<OrgMemberListItem>[] = [];
    if (!m.canManage) return actionsList;
    if (canEditMemberRole) {
      actionsList.push({
        label: "Edit",
        icon: <Pencil className="h-4 w-4" />,
        onClick: openEditDialog,
        testId: `member-edit-${m.id}`,
      });
    }
    if (canRemoveMember) {
      actionsList.push({
        label: "Remove",
        icon: <Trash2 className="h-4 w-4" />,
        onClick: openDeleteDialog,
        variant: "destructive",
        testId: `member-remove-${m.id}`,
      });
    }
    return actionsList;
  };

  const invitationColumns: DataTableColumn<InvitationListItem>[] = [
    { id: "email", header: "Email", cell: (i) => <span className="font-medium">{i.email}</span> },
    {
      id: "role",
      header: "Role",
      cell: (i) => <Badge variant={ROLE_BADGE[i.role] ?? "outline"}>{getRoleDisplayName(i.role as MemberRole)}</Badge>,
    },
    {
      id: "expires",
      header: "Expires",
      cell: (i) =>
        i.status === "expired" ? (
          <span className="text-sm text-destructive">Expired</span>
        ) : (
          <RelativeTime className="text-[13px] text-ink-2" date={i.expiresAt} />
        ),
    },
  ];

  const invitationActions = (i: InvitationListItem): DataTableAction<InvitationListItem>[] => {
    if (!canInviteMembers || busyInvitation === i.id) return [];
    return [
      {
        label: "Resend",
        icon: <Send className="h-4 w-4" />,
        onClick: handleResend,
        testId: `invitation-resend-${i.id}`,
      },
      {
        label: "Revoke",
        icon: <XCircle className="h-4 w-4" />,
        onClick: handleRevoke,
        variant: "destructive",
        testId: `invitation-revoke-${i.id}`,
      },
    ];
  };

  if (sessionLoading || loading) {
    return (
      <ConsolePage>
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-8 w-8 animate-spin text-ink-2" />
        </div>
      </ConsolePage>
    );
  }

  return (
    <ConsolePage data-testid="members-page">
      <PageHead
        title="Staff"
        sub="Who’s in your organization and what they can do."
        actions={
          canInviteMembers ? (
            <Button data-testid="invite-member-button" onClick={() => setInviteDialogOpen(true)}>
              <UserPlus className="mr-2 h-4 w-4" />
              Invite member
            </Button>
          ) : null
        }
      />
      <div className="space-y-8">
        {/* Filters */}
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <span className="text-[13px] text-ink-2">Show:</span>
            <Select value={roleFilter} onValueChange={setRoleFilter}>
              <SelectTrigger className="w-[150px]" data-testid="role-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All members</SelectItem>
                <SelectItem value="owner">Owners only</SelectItem>
                <SelectItem value="admin">Admins only</SelectItem>
                <SelectItem value="member">Members only</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="text-[13px] text-ink-2">
            {filteredMembers.length} member{filteredMembers.length !== 1 ? "s" : ""}
          </div>
        </div>

        {/* Members Table */}
        <DataTable
          data={filteredMembers}
          columns={columns}
          rowKey={(m) => m.id}
          actions={getActions}
          emptyMessage="No members with this role."
        />

        {/* Pending invitations */}
        {canInviteMembers && (
          <div className="space-y-3" data-testid="pending-invitations">
            <div>
              <h2 className="text-xl font-semibold">Pending invitations</h2>
              <p className="text-[13px] text-ink-2">
                They join as soon as they accept. Resend the email or revoke the link at any time.
              </p>
            </div>
            <DataTable
              data={invitations}
              columns={invitationColumns}
              rowKey={(i) => i.id}
              actions={invitationActions}
              emptyMessage="No pending invitations. Press Invite member to add someone."
            />
          </div>
        )}
      </div>

      {/* Invite Dialog */}
      <Dialog open={inviteDialogOpen} onOpenChange={setInviteDialogOpen}>
        <DialogContent data-testid="invite-dialog">
          <DialogHeader>
            <DialogTitle>Invite member</DialogTitle>
            <DialogDescription>ControlClaw emails them a link to join this organization.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="inviteEmail">Email</Label>
              <Input
                id="inviteEmail"
                data-testid="invite-email-input"
                type="email"
                placeholder="email@example.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="inviteRole">Role</Label>
              <Select value={inviteRole} onValueChange={(value) => setInviteRole(value as MemberRole)}>
                <SelectTrigger data-testid="invite-role-select" id="inviteRole">
                  <SelectValue placeholder="Select role" />
                </SelectTrigger>
                <SelectContent>
                  {assignableRoles.map((role) => (
                    <SelectItem key={role} value={role} data-testid={`invite-role-${role}`}>
                      {getRoleDisplayName(role)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[13px] text-ink-2">{getRoleDescription(inviteRole)}.</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setInviteDialogOpen(false)}>
              Cancel
            </Button>
            <Button data-testid="invite-submit" onClick={handleInvite} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Send invitation
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Member Dialog */}
      <Dialog open={editDialogOpen} onOpenChange={setEditDialogOpen}>
        <DialogContent data-testid="edit-member-dialog">
          <DialogHeader>
            <DialogTitle>Edit member</DialogTitle>
            <DialogDescription>Choose a new role for {personLabel(memberToEdit?.user?.name, memberToEdit?.user?.email, "this member")}.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="editRole">Role</Label>
              <Select value={editRole} onValueChange={(value) => setEditRole(value as MemberRole)}>
                <SelectTrigger data-testid="edit-member-role-select" id="editRole">
                  <SelectValue placeholder="Select role" />
                </SelectTrigger>
                <SelectContent>
                  {assignableRoles.map((role) => (
                    <SelectItem key={role} value={role} data-testid={`edit-role-${role}`}>
                      {getRoleDisplayName(role)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[13px] text-ink-2">{getRoleDescription(editRole)}.</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditDialogOpen(false)}>
              Cancel
            </Button>
            <Button data-testid="edit-member-submit" onClick={handleUpdateMember} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Save role
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Member Dialog */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent data-testid="remove-member-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Remove member</AlertDialogTitle>
            <AlertDialogDescription>
              Remove {personLabel(memberToDelete?.user?.name, memberToDelete?.user?.email, "this member")} from the organization? They lose access to its
              agents and settings right away.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="remove-member-confirm"
              onClick={handleRemoveMember}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Remove member
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ConsolePage>
  );
}
