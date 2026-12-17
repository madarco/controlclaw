"use client";

import { LayoutDashboard, ListTodo } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useRouter } from "next/navigation";

interface DashboardKanbanSwitchProps {
  active: "dashboard" | "kanban";
}

/**
 * A reusable toggle switch for navigating between Dashboard and Kanban views.
 * Uses Next.js router for client-side navigation without full page refresh.
 */
export function DashboardKanbanSwitch({ active }: DashboardKanbanSwitchProps) {
  const router = useRouter();

  const handleValueChange = (value: string) => {
    if (value === "dashboard" && active !== "dashboard") {
      router.push("/dashboard");
    } else if (value === "kanban" && active !== "kanban") {
      router.push("/tasks");
    }
  };

  return (
    <Tabs value={active} onValueChange={handleValueChange}>
      <TabsList>
        <TabsTrigger value="dashboard" className="gap-1.5 px-2 sm:px-3">
          <LayoutDashboard className="h-4 w-4" />
          <span className="hidden sm:inline">Dashboard</span>
        </TabsTrigger>
        <TabsTrigger value="kanban" className="gap-1.5 px-2 sm:px-3">
          <ListTodo className="h-4 w-4" />
          <span className="hidden sm:inline">Tasks</span>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}
