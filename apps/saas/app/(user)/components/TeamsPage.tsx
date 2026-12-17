"use client";

import { useEffect, useState, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2, Plus, Pencil, Trash2, Users } from "lucide-react";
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
import { useSession, hasPermission } from "@/lib/auth.client";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";

interface Team {
  id: string;
  name: string;
  organizationId: string;
  createdAt: string;
  updatedAt: string;
}

export function TeamsPage() {
  const { data: session, isPending: sessionLoading } = useSession();
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Dialog states
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [teamToEdit, setTeamToEdit] = useState<Team | null>(null);
  const [teamToDelete, setTeamToDelete] = useState<Team | null>(null);

  // Form state
  const [teamName, setTeamName] = useState("");

  const fetchTeams = useCallback(async () => {
    try {
      setLoading(true);
      const response = await fetch("/api/teams");
      if (!response.ok) {
        throw new Error("Failed to fetch teams");
      }
      const data = await response.json();
      setTeams(data);
    } catch (error) {
      console.error("Error fetching teams:", error);
      toast.error("Couldn’t load teams");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!sessionLoading) {
      fetchTeams();
    }
  }, [fetchTeams, sessionLoading]);

  // Check permission for managing teams
  const canManageTeams = session?.memberRole ? hasPermission(session.memberRole, "manageTeams") : false;

  // Handle create team
  const handleCreateTeam = async () => {
    if (!teamName.trim()) {
      toast.error("Team name is required");
      return;
    }

    try {
      setCreating(true);
      const response = await fetch("/api/teams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: teamName.trim() }),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Couldn’t create the team");
      }

      toast.success("Team created successfully");
      setCreateDialogOpen(false);
      setTeamName("");
      fetchTeams();
    } catch (error) {
      console.error("Error creating team:", error);
      toast.error(error instanceof Error ? error.message : "Couldn’t create the team");
    } finally {
      setCreating(false);
    }
  };

  // Handle update team
  const handleUpdateTeam = async () => {
    if (!teamToEdit || !teamName.trim()) {
      toast.error("Team name is required");
      return;
    }

    try {
      setUpdating(true);
      const response = await fetch("/api/teams", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: teamToEdit.id, name: teamName.trim() }),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Couldn’t update the team");
      }

      toast.success("Team updated");
      setEditDialogOpen(false);
      setTeamToEdit(null);
      setTeamName("");
      fetchTeams();
    } catch (error) {
      console.error("Error updating team:", error);
      toast.error(error instanceof Error ? error.message : "Couldn’t update the team");
    } finally {
      setUpdating(false);
    }
  };

  // Handle delete team
  const handleDeleteTeam = async () => {
    if (!teamToDelete) return;

    try {
      setDeleting(true);
      const response = await fetch(`/api/teams?id=${teamToDelete.id}`, {
        method: "DELETE",
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Couldn’t delete the team");
      }

      toast.success("Team deleted");
      setDeleteDialogOpen(false);
      setTeamToDelete(null);
      fetchTeams();
    } catch (error) {
      console.error("Error deleting team:", error);
      toast.error(error instanceof Error ? error.message : "Couldn’t delete the team");
    } finally {
      setDeleting(false);
    }
  };

  // Open edit dialog
  const openEditDialog = (team: Team) => {
    setTeamToEdit(team);
    setTeamName(team.name);
    setEditDialogOpen(true);
  };

  // Open delete dialog
  const openDeleteDialog = (team: Team) => {
    setTeamToDelete(team);
    setDeleteDialogOpen(true);
  };

  // Table columns
  const columns: DataTableColumn<Team>[] = [
    {
      id: "name",
      header: "Team name",
      cell: (team) => (
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-ink-2" />
          <span className="font-medium">{team.name}</span>
        </div>
      ),
    },
    {
      id: "createdAt",
      header: "Created",
      cell: (team) => <RelativeTime date={team.createdAt} />,
    },
  ];

  // Table actions
  const getActions = (team: Team): DataTableAction<Team>[] =>
    canManageTeams
      ? [
          {
            label: "Edit",
            icon: <Pencil className="h-4 w-4" />,
            onClick: openEditDialog,
            testId: `team-edit-${team.id}`,
          },
          {
            label: "Delete",
            icon: <Trash2 className="h-4 w-4" />,
            onClick: openDeleteDialog,
            variant: "destructive",
            testId: `team-delete-${team.id}`,
          },
        ]
      : [];

  if (sessionLoading || loading) {
    return (
      <ConsolePage>
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-8 w-8 animate-spin text-ink-2" />
        </div>
      </ConsolePage>
    );
  }

  if (!canManageTeams) {
    return (
      <ConsolePage data-testid="teams-page-no-permission">
        <PageHead title="Teams" sub="You don’t have permission to manage teams." />
      </ConsolePage>
    );
  }

  return (
    <ConsolePage data-testid="teams-page">
      <PageHead
        title="Teams"
        sub="Group the members of your organization."
        actions={
          <Button data-testid="create-team-button" onClick={() => setCreateDialogOpen(true)}>
            <Plus className="mr-2 h-4 w-4" />
            Create team
          </Button>
        }
      />
      <div className="space-y-8">

        {/* Teams Table */}
        <DataTable
          data={teams}
          columns={columns}
          rowKey={(team) => team.id}
          actions={getActions}
          emptyMessage="No teams yet. Press Create team to add one."
        />
      </div>

      {/* Create Team Dialog */}
      <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <DialogContent data-testid="create-team-dialog">
          <DialogHeader>
            <DialogTitle>Create team</DialogTitle>
            <DialogDescription>
              Choose a name for the new team.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="teamName">Team name</Label>
              <Input
                id="teamName"
                data-testid="team-name-input"
                placeholder="For example, Support"
                value={teamName}
                onChange={(e) => setTeamName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleCreateTeam()}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateDialogOpen(false)}>
              Cancel
            </Button>
            <Button data-testid="create-team-submit" onClick={handleCreateTeam} disabled={creating}>
              {creating ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Create team
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Team Dialog */}
      <Dialog open={editDialogOpen} onOpenChange={setEditDialogOpen}>
        <DialogContent data-testid="edit-team-dialog">
          <DialogHeader>
            <DialogTitle>Rename team</DialogTitle>
            <DialogDescription>The new name shows wherever the team appears.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="editTeamName">Team name</Label>
              <Input
                id="editTeamName"
                data-testid="edit-team-name-input"
                placeholder="For example, Support"
                value={teamName}
                onChange={(e) => setTeamName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleUpdateTeam()}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditDialogOpen(false)}>
              Cancel
            </Button>
            <Button data-testid="edit-team-submit" onClick={handleUpdateTeam} disabled={updating}>
              {updating ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Save name
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Team Dialog */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent data-testid="delete-team-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete team</AlertDialogTitle>
            <AlertDialogDescription>
              Delete “{teamToDelete?.name}”? Its members stay in the organization but leave this team.
              You can’t undo this.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="delete-team-confirm"
              onClick={handleDeleteTeam}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Delete team
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ConsolePage>
  );
}
