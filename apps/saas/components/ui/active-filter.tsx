"use client";

import { X } from "lucide-react";
import { Button } from "@/components/ui/button";

interface ActiveFilterProps {
  label: string;
  value: string;
  onClear: () => void;
  icon?: React.ReactNode;
}

/**
 * A reusable component for showing an active filter with a clear button.
 * Styled to match the filter bar pattern used across settings pages.
 */
export function ActiveFilter({ label, value, onClear, icon }: ActiveFilterProps) {
  return (
    <div className="flex items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        className="h-7 text-xs border-dashed hover:border-solid"
      >
        {icon && <span className="mr-1.5">{icon}</span>}
        <span className="text-muted-foreground">{label}:</span>
        <span className="ml-1 font-medium">{value}</span>
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="h-7 px-1.5 text-xs text-muted-foreground hover:text-foreground"
        onClick={onClear}
      >
        Clear
        <X className="h-3.5 w-3.5 ml-1" />
      </Button>
    </div>
  );
}
