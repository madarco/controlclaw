import { cn } from "@/lib/utils";

interface ConsolePageProps {
  className?: string;
  "data-testid"?: string;
  children: React.ReactNode;
}

/** The console's page container: one column, centred, with the console's gutters. */
export function ConsolePage({ className, children, ...props }: ConsolePageProps) {
  return (
    <div
      data-testid={props["data-testid"]}
      className={cn("mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9", className)}
    >
      {children}
    </div>
  );
}
