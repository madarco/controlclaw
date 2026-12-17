/**
 * The name people know an agent by: the display name given at creation (kept in the config
 * metadata), or the box's hostname when there is none.
 */
export function agentDisplayName(row: { name: string; config?: { metadata: unknown } | null }): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}
