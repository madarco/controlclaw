import type { ReactNode } from "react";
import { Loader2, type LucideIcon } from "lucide-react";

/**
 * The dashed "Nothing here yet" box of a list, and its loading state. While loading, the empty
 * state is rendered invisibly under the loading text, so the box is exactly as tall as the empty
 * state it usually resolves to and nothing below it moves when the list arrives.
 */
export function ListEmptyState({
  icon: Icon,
  title,
  children,
  loading = false,
  loadingText = "Reading your firewall…",
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  loading?: boolean;
  loadingText?: string;
}) {
  return (
    <div
      className="relative rounded-xl border border-dashed px-6 py-14 text-center"
      aria-busy={loading || undefined}
    >
      <div className={loading ? "invisible" : undefined} aria-hidden={loading || undefined}>
        <Icon className="mx-auto mb-4 size-7 text-muted-foreground" />
        <h3 className="font-medium">{title}</h3>
        <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
          {children}
        </p>
      </div>
      {loading && (
        <p className="absolute inset-0 flex items-center justify-center gap-2 px-6 text-muted-foreground">
          <Loader2 className="size-4 shrink-0 animate-spin" />
          {loadingText}
        </p>
      )}
    </div>
  );
}
