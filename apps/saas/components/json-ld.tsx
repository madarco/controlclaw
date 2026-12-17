import { absoluteUrl, SITE_NAME, SITE_URL } from "@/lib/site";

type Thing = Record<string, unknown>;

/**
 * One `<script type="application/ld+json">` with schema.org data. Pass one object or several; several
 * go in an `@graph`. `<` is escaped so no text in the data can close the script tag.
 */
export function JsonLd({ data }: { data: Thing | Thing[] }) {
  const body = Array.isArray(data) ? { "@context": "https://schema.org", "@graph": data } : { "@context": "https://schema.org", ...data };
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(body).replace(/</g, "\\u003c") }} />;
}

/** The company, as the publisher of every page. */
export const ORGANIZATION: Thing = {
  "@type": "Organization",
  "@id": `${SITE_URL}/#organization`,
  name: SITE_NAME,
  legalName: "Waldos LLC",
  url: `${SITE_URL}/`,
  logo: absoluteUrl("/apple-touch-icon.png"),
  email: "hello@controlclaw.com",
  sameAs: ["https://github.com/madarco/controlclaw"],
};

/** A breadcrumb trail: `[["Docs", "/docs"], ["Firewall", "/docs/firewall"]]`, Home first. */
export function breadcrumbs(trail: [name: string, path: string][]): Thing {
  const items: [string, string][] = [["Home", "/"], ...trail];
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map(([name, path], i) => ({ "@type": "ListItem", position: i + 1, name, item: absoluteUrl(path) })),
  };
}

/** A question-and-answer list, for a page that shows those questions and answers. */
export function faqPage(items: { q: string; a: string }[]): Thing {
  return {
    "@type": "FAQPage",
    mainEntity: items.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
  };
}
