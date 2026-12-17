import type { ReactNode } from "react";
import Link from "next/link";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { Step, Steps } from "fumadocs-ui/components/steps";
import type { MDXComponents } from "mdx/types";
import { CircleAlert, CircleCheck, Info, Lightbulb, TriangleAlert, ArrowRight } from "lucide-react";

type CalloutType = "info" | "tip" | "warn" | "warning" | "error" | "success" | "idea";

const CALLOUT_ICONS = {
  info: Info,
  tip: Lightbulb,
  idea: Lightbulb,
  warn: TriangleAlert,
  warning: TriangleAlert,
  error: CircleAlert,
  success: CircleCheck,
} as const;

/** The callout of theme/Docs.html (`.fd-callout`): an icon, an optional title, the text. */
export function Callout({ type = "info", title, children }: { type?: CalloutType; title?: ReactNode; children?: ReactNode }) {
  const Icon = CALLOUT_ICONS[type] ?? Info;
  return (
    <div className="fd-callout not-prose" data-type={type === "warn" ? "warning" : type}>
      <Icon aria-hidden="true" />
      <div>
        {title ? <span className="fd-callout-title">{title}</span> : null}
        <div className="fd-callout-body">{children}</div>
      </div>
    </div>
  );
}

/** The link cards of theme/Docs.html (`.fd-cards`): two columns, one on phones. */
export function Cards({ children }: { children?: ReactNode }) {
  return <div className="fd-cards not-prose">{children}</div>;
}

export function Card({
  title,
  description,
  href,
  icon,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  href?: string;
  icon?: ReactNode;
  children?: ReactNode;
}) {
  const body = (
    <>
      {icon ?? (href ? <ArrowRight aria-hidden="true" /> : null)}
      <b>{title}</b>
      {description ? <p>{description}</p> : null}
      {children ? <div className="fd-card-body">{children}</div> : null}
    </>
  );
  return href ? (
    <Link className="fd-card" href={href}>
      {body}
    </Link>
  ) : (
    <div className="fd-card">{body}</div>
  );
}

/** Fumadocs' MDX components, with the callout and cards of the design. */
export const docsMdxComponents: MDXComponents = {
  ...defaultMdxComponents,
  Callout,
  Cards,
  Card,
  Steps,
  Step,
};
