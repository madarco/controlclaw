/** MCP OAuth scopes. Client-safe: the consent page imports these. */

/** Reads only: tools with `readOnly: true`. */
export const SCOPE_READ = "cc:read";
/** Changes, on top of reads. The role still decides what the person may change. */
export const SCOPE_WRITE = "cc:write";
export const MCP_SCOPES = ["openid", "profile", "offline_access", SCOPE_READ, SCOPE_WRITE];
