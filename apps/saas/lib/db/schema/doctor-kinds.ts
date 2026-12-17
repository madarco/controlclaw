/**
 * What a Doctor session is for (docs/plans/template-ai-sessions.md). The same words as the
 * firewall's (rust/bins/mitm-agent/src/integrations/doctor/mod.rs). 
 * No table here: a file of its own so a client component can import the list without the schema.
 */
export const DOCTOR_KINDS = [
  "repair-agent",
  "repair-firewall",
  "template-capture",
  "template-repair",
  "template-check",
  "finding",
] as const;
export type DoctorKind = (typeof DOCTOR_KINDS)[number];
