/**
 * `GET /dashboard/doctor/firewall?vm=<id>`: the one address that opens Doctor's own page on the
 * firewall (`https://<firewall>/__cc/doctor/start/`) from outside the console. The agent box's
 * sidebar and its `/__cc/doctor/...` redirect use it, and so does the firewall's Logs page header
 * (apps/saas/docs/features/agent-doctor.md, "Where to find it").
 *
 * Neither box can sign the firewall's open intent: only the console holds that key. So the link
 * comes here, the console signs a `doctor-start` intent for an owner or admin with `vm` preselected,
 * and the browser goes on to the firewall, which still checks that this browser is enrolled. When
 * that cannot happen (a member, the firewall down or too old, no credential), the browser lands on
 * the Doctor tab with `?open=doctor-firewall`, where the same entry says why when pressed.
 *
 * Pure apart from `deps`, so it can be tested without a database.
 */

export const DOCTOR_FIREWALL_ENTRY = "/dashboard/doctor/firewall";
/** The query the Doctor tab reads to point at its "Doctor on your firewall" entry. */
export const OPEN_DOCTOR_FIREWALL = "doctor-firewall";

const VM_ID = /^[a-zA-Z0-9_-]{1,100}$/;

export interface DoctorEntrySession {
  organizationId: string;
  userId: string;
  memberRole: string;
  email: string | null;
}

export interface DoctorEntryTarget {
  id: string;
  role: string;
}

export interface DoctorEntryDeps {
  /** The signed-in person and their active organization, or null when there is no usable session. */
  session: () => Promise<DoctorEntrySession | null>;
  /** The agent or firewall with this id in the organization, or null. */
  findTarget: (organizationId: string, vmId: string) => Promise<DoctorEntryTarget | null>;
  /** The organization's firewall, for a link that names no agent. */
  firewallOf: (organizationId: string) => Promise<DoctorEntryTarget | null>;
  /** The firewall's Doctor start URL, carrying the signed intent. Throws when it cannot be opened. */
  open: (session: DoctorEntrySession, vmId: string) => Promise<{ url: string }>;
}

/** The Doctor tab this target's entry lives on, pointed at the firewall entry. */
export function doctorTabPath(target: DoctorEntryTarget): string {
  const query = `?open=${OPEN_DOCTOR_FIREWALL}#doctor`;
  return target.role === "mitm" ? `/dashboard/firewall${query}` : `/dashboard/agents/${encodeURIComponent(target.id)}${query}`;
}

/** Where `GET /dashboard/doctor/firewall?vm=<vmParam>` sends the browser. */
export async function doctorFirewallEntry(vmParam: string | null, deps: DoctorEntryDeps): Promise<string> {
  const vmId = vmParam && VM_ID.test(vmParam) ? vmParam : null;
  const session = await deps.session();
  if (!session) {
    const back = vmId ? `${DOCTOR_FIREWALL_ENTRY}?vm=${encodeURIComponent(vmId)}` : DOCTOR_FIREWALL_ENTRY;
    return `/login?returnUrl=${encodeURIComponent(back)}`;
  }
  const target = vmId ? await deps.findTarget(session.organizationId, vmId) : await deps.firewallOf(session.organizationId);
  // Not in the organization this person has open (or no firewall at all): the agent list, where they can switch.
  if (!target) return "/dashboard/agents";
  if (!["owner", "admin"].includes(session.memberRole)) return doctorTabPath(target);
  try {
    return (await deps.open(session, target.id)).url;
  } catch {
    // The tab's entry makes the same request on a click and shows the reason there.
    return doctorTabPath(target);
  }
}
