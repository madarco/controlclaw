"use client";

import { useEffect, useState, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
import { Loader2, UserPlus, Mail, Send, XCircle, Clock } from "lucide-react";
import { toast } from "sonner";
import { DataTable, DataTableColumn, DataTableAction } from "@/components/ui/data-table";
import { useSession, hasPermission, getRoleDisplayName, type MemberRole } from "@/lib/auth.client";
import { orpc } from "@/lib/orpc.client";
import type { InvitationListItem } from "@/app/(iam)/lib/members.schema";
import { format, formatDistanceToNow, isPast } from "date-fns";
import Link from "next/link";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { invitationSentLine } from "../lib/invitation-words";

type StatusFilter = "all" | "pending" | "accepted" | "cancelled" | "expired";

const STATUS_BADGE: Record<string, "default" | "secondary" | "outline" | "destructive"> = {
  pending: "default",
  accepted: "secondary",
  cancelled: "outline",
  expired: "destructive",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function InvitationsPage() {
  const { data: session, isPending: sessionLoading } = useSession();
  const [invitations, setInvitations] = useState<InvitationListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [invitationToCancel, setInvitationToCancel] = useState<InvitationListItem | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [resending, setResending] = useState<string | null>(null);

  const fetchInvitations = useCallback(async () => {
    try {
      setLoading(true);
      setInvitations(await orpc.members.listInvitations({ status: statusFilter }));
    } catch (error) {
      console.error("Error fetching invitations:", error);
      toast.error("Couldn’t load invitations. Refresh the page to try again.");
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    if (!sessionLoading) {
      fetchInvitations();
    }
  }, [fetchInvitations, sessionLoading]);

  const canInviteMembers = session?.memberRole ? hasPermission(session.memberRole, "inviteMembers") : false;

  const handleCancelInvitation = async () => {
    if (!invitationToCancel) return;
    try {
      setCancelling(true);
      await orpc.members.revokeInvitation({ invitationId: invitationToCancel.id });
      toast.success("Invitation revoked");
      setCancelDialogOpen(false);
      setInvitationToCancel(null);
      fetchInvitations();
    } catch (error) {
      toast.error(errorMessage(error, "Couldn’t revoke the invitation"));
    } finally {
      setCancelling(false);
    }
  };

  const handleResendInvitation = async (invitation: InvitationListItem) => {
    try {
      setResending(invitation.id);
      const sent = await orpc.members.resendInvitation({ invitationId: invitation.id });
      toast.success(invitationSentLine(invitation.email, sent.delivery, { again: true }));
      fetchInvitations();
    } catch (error) {
      toast.error(errorMessage(error, "Couldn’t resend the invitation"));
    } finally {
      setResending(null);
    }
  };

  const openCancelDialog = (invitation: InvitationListItem) => {
    setInvitationToCancel(invitation);
    setCancelDialogOpen(true);
  };

  const columns: DataTableColumn<InvitationListItem>[] = [
    {
      id: "email",
      header: "Email",
      cell: (invitation) => (
        <div className="flex items-center gap-2">
          <Mail className="h-4 w-4 text-ink-2" />
          <span className="font-medium">{invitation.email}</span>
        </div>
      ),
    },
    {
      id: "role",
      header: "Role",
      cell: (invitation) => <Badge variant="outline">{getRoleDisplayName(invitation.role as MemberRole)}</Badge>,
    },
    {
      id: "team",
      header: "Team",
      cell: (invitation) => (
        <span className="text-sm">{invitation.teamName || <span className="text-ink-2">No team</span>}</span>
      ),
    },
    {
      id: "status",
      header: "Status",
      cell: (invitation) => (
        <Badge variant={STATUS_BADGE[invitation.status] ?? "outline"}>
          {invitation.status.charAt(0).toUpperCase() + invitation.status.slice(1)}
        </Badge>
      ),
    },
    {
      id: "expires",
      header: "Expires",
      cell: (invitation) => (
        <div className="flex items-center gap-1 text-sm text-ink-2">
          <Clock className="h-3 w-3" />
          {isPast(new Date(invitation.expiresAt)) ? (
            <span className="text-destructive">Expired</span>
          ) : (
            formatDistanceToNow(new Date(invitation.expiresAt), { addSuffix: true })
          )}
        </div>
      ),
    },
    {
      id: "inviter",
      header: "Sent by",
      cell: (invitation) => <span className="text-sm">{invitation.inviterName || invitation.inviterEmail || "Unknown"}</span>,
    },
    {
      id: "sentAt",
      header: "Sent",
      cell: (invitation) => (
        <span className="text-sm text-ink-2">{format(new Date(invitation.createdAt), "MMM d, yyyy")}</span>
      ),
    },
  ];

  const getActions = (invitation: InvitationListItem): DataTableAction<InvitationListItem>[] => {
    const actions: DataTableAction<InvitationListItem>[] = [];
    // Accepted and cancelled invitations are history; only a live or expired one can be acted on.
    if (!canInviteMembers || (invitation.status !== "pending" && invitation.status !== "expired")) return actions;

    actions.push({
      label: resending === invitation.id ? "Resending…" : "Resend",
      icon: resending === invitation.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />,
      onClick: handleResendInvitation,
      testId: `invitation-resend-${invitation.id}`,
    });
    actions.push({
      label: "Revoke",
      icon: <XCircle className="h-4 w-4" />,
      onClick: openCancelDialog,
      variant: "destructive",
      testId: `invitation-cancel-${invitation.id}`,
    });
    return actions;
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
    <ConsolePage data-testid="invitations-page">
      <PageHead
        title="Invitations"
        sub="Resend or revoke invitations, and see who accepted."
        actions={
          canInviteMembers ? (
            <Button data-testid="invite-member-button" asChild>
              <Link href="/settings/members">
                <UserPlus className="mr-2 h-4 w-4" />
                Invite member
              </Link>
            </Button>
          ) : null
        }
      />
      <div className="space-y-8">
        {/* Filters */}
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <span className="text-sm text-ink-2">Status:</span>
            <Select value={statusFilter} onValueChange={(value) => setStatusFilter(value as StatusFilter)}>
              <SelectTrigger className="w-[150px]" data-testid="status-filter">
                <SelectValue placeholder="All statuses" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="pending">Pending</SelectItem>
                <SelectItem value="accepted">Accepted</SelectItem>
                <SelectItem value="cancelled">Cancelled</SelectItem>
                <SelectItem value="expired">Expired</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="text-sm text-ink-2">
            {invitations.length} invitation{invitations.length !== 1 ? "s" : ""}
          </div>
        </div>

        {/* Invitations Table */}
        <DataTable
          data={invitations}
          columns={columns}
          rowKey={(invitation) => invitation.id}
          actions={canInviteMembers ? getActions : undefined}
          emptyMessage={statusFilter === "all" ? "No invitations yet. Invite people from the Staff page." : `No ${statusFilter} invitations.`}
        />
      </div>

      {/* Revoke Invitation Dialog */}
      <AlertDialog open={cancelDialogOpen} onOpenChange={setCancelDialogOpen}>
        <AlertDialogContent data-testid="cancel-invitation-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke invitation</AlertDialogTitle>
            <AlertDialogDescription>
              Revoke the invitation to <strong>{invitationToCancel?.email}</strong>? Their link stops working
              immediately.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep invitation</AlertDialogCancel>
            <AlertDialogAction
              data-testid="cancel-invitation-confirm"
              onClick={handleCancelInvitation}
              disabled={cancelling}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {cancelling ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Revoke invitation
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ConsolePage>
  );
}
