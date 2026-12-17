"use client";

import type { ComponentProps } from "react";
import Link from "next/link";
import { Menu, Search } from "lucide-react";
import { useNotebookLayout } from "fumadocs-ui/layouts/notebook";
import { LinkItem } from "fumadocs-ui/layouts/shared";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import { BrandMark } from "@/components/brand-mark";
import { GITHUB_URL, SIGN_UP_HREF } from "@/lib/site-links";

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="dh-i">
      <path
        fill="currentColor"
        d="M12 .3C5.4.3 0 5.7 0 12.3c0 5.3 3.4 9.8 8.2 11.4.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 24 12.3C24 5.7 18.6.3 12 .3z"
      />
    </svg>
  );
}

/**
 * The docs top bar (theme/Docs.html `#nd-nav`), as Fumadocs' header slot so it can open the
 * search dialog and the phone drawer. It looks like the marketing nav: the logo goes back to the
 * site, the links come from the layout's `links`. Styled in fumadocs.css.
 */
export function DocsHeader(props: ComponentProps<"header">) {
  const { slots, navItems } = useNotebookLayout();
  const search = useSearchContext();
  const SidebarTrigger = slots.sidebar.trigger;
  const ThemeSwitch = slots.themeSwitch;

  return (
    <header id="nd-nav" {...props}>
      <div className="dh-row">
        <SidebarTrigger className="dh-menu" aria-label="Open the docs menu">
          <Menu aria-hidden="true" />
        </SidebarTrigger>
        <Link className="dh-brand" href="/">
          <BrandMark size={24} />
          <span>ControlClaw</span>
          <em>Docs</em>
        </Link>
        <nav className="dh-links" aria-label="Site">
          {navItems.map((item, i) =>
            item.type !== "menu" && item.type !== "custom" ? (
              <LinkItem key={i} item={item} className="dh-link">
                {item.text}
              </LinkItem>
            ) : null,
          )}
        </nav>
        <div className="dh-spacer" />
        {search.enabled ? (
          <button type="button" className="dh-search" aria-label="Search docs" onClick={() => search.setOpenSearch(true)}>
            <Search aria-hidden="true" className="dh-i" />
            <span>Search docs…</span>
            <kbd>⌘K</kbd>
          </button>
        ) : null}
        {ThemeSwitch ? <ThemeSwitch className="dh-theme" /> : null}
        <a className="dh-btn dh-gh" href={GITHUB_URL} target="_blank" rel="noopener">
          <GitHubIcon />
          GitHub
        </a>
        <a className="dh-btn dh-primary" href={SIGN_UP_HREF}>
          <span className="dh-l">Start a trial</span>
          <span className="dh-s">Trial</span>
        </a>
      </div>
    </header>
  );
}
