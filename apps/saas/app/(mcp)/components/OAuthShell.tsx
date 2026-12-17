import { AuthShell } from "@/app/(auth)/components/AuthShell";

/**
 * The frame around the MCP sign-in pages: the same rail and type as the console's sign-in pages
 * (`AuthShell`), with the page's content in one card.
 */
export function OAuthShell({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <AuthShell>
      <div className="ob-eyebrow" style={{ marginBottom: 14 }}>
        Connect an app
      </div>
      <div className="ob-card" data-testid={testId}>
        {children}
      </div>
    </AuthShell>
  );
}
