import "./auth-shell.css";
import Link from "next/link";
import { useId } from "react";
import { KeyRound, Lock, ShieldCheck, Waypoints } from "lucide-react";
import { RailLegal } from "./RailLegal";

/**
 * The frame of the onboarding wizard and of every sign-in page: the warm rail on the left with the
 * brand, and the content on the right. Below 900px the rail is hidden and the brand moves to the
 * top bar. Styles are in `auth-shell.css`, scoped under `.ob-root`; dark mode follows the console's
 * `.dark` class.
 */

export function BrandMark() {
  // Two marks can be on one page (the rail and the phone top bar), so the gradient id is unique.
  const gradient = useId();
  return (
    <svg className="mark" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="oklch(0.6 0.18 265)" />
          <stop offset="100%" stopColor="oklch(0.35 0.17 265)" />
        </linearGradient>
      </defs>
      <path d="M24 3 L42 10 L42 24 C42 34 34 42 24 45 C14 42 6 34 6 24 L6 10 Z" fill={`url(#${gradient})`} />
      <path d="M15 18 C18 23 20 28 19 34" stroke="white" strokeWidth="2.4" strokeLinecap="round" fill="none" opacity=".95" />
      <path d="M22 15 C25 21 27 28 25 35" stroke="white" strokeWidth="2.4" strokeLinecap="round" fill="none" opacity=".95" />
      <path d="M29 16 C32 22 33 28 31 34" stroke="white" strokeWidth="2.4" strokeLinecap="round" fill="none" opacity=".95" />
    </svg>
  );
}

/**
 * The left rail. `children` goes under the headline: the wizard's steps, or `SignInRailPoints`.
 * `trust` adds the compliance and checkout badges, which belong next to the plan and payment steps
 * only, not on a sign-in page.
 */
export function AuthRail({ children, legal, trust }: { children?: React.ReactNode; legal?: React.ReactNode; trust?: boolean }) {
  return (
    <aside className="ob-rail">
      <Link href="/" className="ob-brand" style={{ color: "inherit", textDecoration: "none" }}>
        <BrandMark /> ControlClaw
      </Link>
      <div className="ob-rail-lede">
        The safest way to run <span className="serif">OpenClaw</span> in production.
      </div>
      {children}
      <div className="ob-rail-foot">
        {trust ? (
          <div className="ob-trust">
            <div className="ob-trust-row">
              <ShieldCheck size={15} /> SOC 2 Type II · GDPR ready
            </div>
            <div className="ob-trust-sep" />
            <div className="ob-trust-row">
              <Lock size={15} /> PCI-DSS Level 1 secure checkout
            </div>
          </div>
        ) : null}
        <RailLegal trust={trust}>{legal}</RailLegal>
      </div>
    </aside>
  );
}

const POINTS = [
  { Icon: ShieldCheck, title: "Each agent has its own firewall", desc: "Every request it makes is checked against your rules." },
  { Icon: KeyRound, title: "Logins stay on your firewall", desc: "Website passwords and app tokens are kept there, not in the console." },
  { Icon: Waypoints, title: "You approve what matters", desc: "Risky changes wait for a code sent to you." },
];

/** What the rail says on a sign-in page, where there are no steps to show. */
export function SignInRailPoints() {
  return (
    <div className="ob-rail-points">
      {POINTS.map(({ Icon, title, desc }) => (
        <div key={title} className="ob-rail-point">
          <div className="ob-rail-point-ico">
            <Icon size={15} />
          </div>
          <div>
            <div className="ob-rail-point-title">{title}</div>
            <div className="ob-rail-point-desc">{desc}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * A whole page: rail, top bar, content. `rail` defaults to the sign-in points; `top` is the link at
 * the top right ("New here? Create an account").
 */
export function AuthShell({
  children,
  rail,
  top,
  width = "narrow",
  testId,
}: {
  children: React.ReactNode;
  rail?: React.ReactNode;
  top?: React.ReactNode;
  width?: "narrow" | "mid";
  testId?: string;
}) {
  return (
    <div className="ob-root ob-shell" data-testid={testId}>
      {rail ?? (
        <AuthRail>
          <SignInRailPoints />
        </AuthRail>
      )}
      <div className="ob-main">
        <AuthTopBar>{top}</AuthTopBar>
        <div className={`ob-content ${width}`}>{children}</div>
      </div>
    </div>
  );
}

/** The top bar of the right pane: the brand on a phone, and a link on the right. */
export function AuthTopBar({ children }: { children?: React.ReactNode }) {
  return (
    <div className="ob-main-top">
      <Link href="/" className="ob-mobile-brand" style={{ textDecoration: "none" }}>
        <BrandMark /> ControlClaw
      </Link>
      {children ? <span className="ob-top-end">{children}</span> : null}
    </div>
  );
}

/** The heading of a sign-in page: same type as the wizard's steps, with an optional eyebrow. */
export function AuthHead({ eyebrow, title, sub }: { eyebrow?: string; title: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div>
      {eyebrow ? <div className="ob-eyebrow">{eyebrow}</div> : null}
      <h1 className="ob-title" style={eyebrow ? undefined : { marginTop: 0 }}>
        {title}
      </h1>
      {sub ? <p className="ob-sub">{sub}</p> : null}
    </div>
  );
}
