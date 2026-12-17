import * as React from "react";
import { EmailLink, EmailText, emailColors } from "./EmailLayout";

export type OpsFact = { label: string; value: string; warn?: boolean };
export type OpsRelated = { line: string; link: string };

const cell: React.CSSProperties = { padding: "4px 0", fontSize: 14, lineHeight: "20px", verticalAlign: "top" };

/** Label and value rows, for the emails the ControlClaw team gets (new sign-up, new agent). */
export function OpsFacts({ facts }: { facts: OpsFact[] }) {
  return (
    <table role="presentation" cellPadding={0} cellSpacing={0} style={{ width: "100%", borderCollapse: "collapse", margin: "0 0 16px" }}>
      <tbody>
        {facts.map((f) => (
          <tr key={f.label}>
            <td style={{ ...cell, color: emailColors.muted, width: 130, paddingRight: 12 }}>{f.label}</td>
            <td style={{ ...cell, color: f.warn ? emailColors.warning : emailColors.ink, fontWeight: f.warn ? 600 : 400, wordBreak: "break-word" }}>{f.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Other organizations from the same sign-in IP or trial card, or a line saying there are none. */
export function OpsRelatedOrgs({ related, title }: { related: OpsRelated[]; title: string }) {
  return (
    <>
      <EmailText small style={{ margin: "8px 0 4px", color: related.length ? emailColors.warning : emailColors.muted, fontWeight: related.length ? 600 : 400 }}>
        {related.length ? title : `${title}: none.`}
      </EmailText>
      {related.map((r) => (
        <EmailText key={r.link} small style={{ margin: "0 0 4px" }}>
          <EmailLink href={r.link}>{r.line}</EmailLink>
        </EmailText>
      ))}
    </>
  );
}
