"use client";

import { useEffect, useRef, useState } from "react";
import Script from "next/script";
import { usePathname } from "next/navigation";
import { useTheme } from "next-themes";
import { orpc } from "@/lib/orpc.client";
import { clearCookies } from "@/lib/consent";
import { CHATWOOT_COOKIE, CHATWOOT_USER_KEY, chatHiddenOn, type ChatwootConfig, type ChatwootUser } from "../lib/chatwoot";

/** Marks `<html>` while the bubble is on screen, so the toasts can make room for it (globals.css). */
const BUBBLE_ATTRIBUTE = "data-support-chat";

/** Whether the chat can be opened on this page right now. Read by `openSupportChat`. */
let openable = false;

/**
 * The Chatwoot bubble. Mounted by `ConsentGate` once the visitor has accepted, so neither the SDK
 * nor the identity request happens before that.
 *
 * `hidden` is true while the consent banner is up: the bubble sits over the banner's right-hand
 * button on a phone.
 */
export function ChatwootWidget({ config, hidden }: { config: ChatwootConfig; hidden: boolean }) {
  const pathname = usePathname();
  const { resolvedTheme } = useTheme();
  const scheme: "light" | "dark" = resolvedTheme === "dark" ? "dark" : "light";
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<ChatwootUser | null>(null);
  // Loaded once and kept: the SDK cannot be taken out of the page, and a client-side navigation
  // onto a page without the bubble only hides it.
  const [wanted, setWanted] = useState(false);
  const here = !chatHiddenOn(pathname);
  if (here && !wanted) setWanted(true);

  // Who the visitor is, asked for while the SDK downloads. The SDK only starts once it is known,
  // because the stored conversation may belong to someone else (`forgetAnotherUser`).
  const identity = useRef<Promise<ChatwootUser | null> | null>(null);
  // Read by the ready handler, which is bound once.
  const latest = useRef({ pathname, scheme });
  latest.current = { pathname, scheme };

  useEffect(() => {
    if (!wanted) return;
    identity.current ??= orpc.support.chatwootUser().catch(() => null);
    let live = true;

    const onReady = async () => {
      const chat = window.$chatwoot;
      const who = await identity.current;
      if (!chat || !live) return;
      if (who) {
        chat.setUser(who.identifier, {
          name: who.name,
          email: who.email,
          ...(who.identifierHash ? { identifier_hash: who.identifierHash } : {}),
        });
        chat.setCustomAttributes({ ...who.attributes, current_page: latest.current.pathname ?? "" });
      }
      chat.setColorScheme(latest.current.scheme);
      setUser(who);
      setReady(true);
    };
    window.addEventListener("chatwoot:ready", onReady);
    // Mounted again after the SDK already started (the gate re-rendered it): there is no second
    // `chatwoot:ready`, so catch up now.
    if (window.$chatwoot?.hasLoaded) void onReady();
    return () => {
      live = false;
      window.removeEventListener("chatwoot:ready", onReady);
    };
  }, [wanted]);

  const visible = ready && here && !hidden;
  useEffect(() => {
    openable = visible;
    if (!ready) return;
    window.$chatwoot?.toggleBubbleVisibility(visible ? "show" : "hide");
    document.documentElement.toggleAttribute(BUBBLE_ATTRIBUTE, visible);
  }, [ready, visible]);

  useEffect(() => {
    if (ready && user && pathname) window.$chatwoot?.setCustomAttributes({ current_page: pathname });
  }, [ready, user, pathname]);

  useEffect(() => {
    if (ready) window.$chatwoot?.setColorScheme(scheme);
  }, [ready, scheme]);

  useEffect(
    () => () => {
      openable = false;
      document.documentElement.removeAttribute(BUBBLE_ATTRIBUTE);
    },
    [],
  );

  if (!wanted) return null;
  return (
    <Script
      id="chatwoot-sdk"
      src={`${config.baseUrl}/packs/js/sdk.js`}
      strategy="lazyOnload"
      onLoad={async () => {
        const who = await (identity.current ?? Promise.resolve(null));
        forgetAnotherUser(who?.identifier ?? "");
        window.chatwootSettings = { position: "right", type: "standard", darkMode: latest.current.scheme };
        window.chatwootSDK?.run({ websiteToken: config.websiteToken, baseUrl: config.baseUrl });
      }}
    />
  );
}

/**
 * Start a fresh conversation when the stored one belonged to a user who is not the one here now.
 *
 * The SDK keeps the conversation in its `cw_*` cookies and carries it across a `setUser` with another
 * id, so without this the next person to sign in on a shared computer would open the last one's
 * thread. Signing out calls `$chatwoot.reset()` too (`lib/auth.client.ts`); this also covers a
 * session that ended any other way. A visitor who chatted before signing in keeps that thread:
 * the stored id is empty then, and Chatwoot attaches the conversation to the user they become.
 * Runs before the SDK starts, which is the only time clearing the cookies is enough.
 */
function forgetAnotherUser(identifier: string): void {
  let previous: string | null = null;
  try {
    previous = window.localStorage.getItem(CHATWOOT_USER_KEY);
    window.localStorage.setItem(CHATWOOT_USER_KEY, identifier);
  } catch {
    // No storage, so no memory of who was here: a signed-out visitor starts clean every time.
    if (!identifier) clearCookies(CHATWOOT_COOKIE);
    return;
  }
  if (previous && previous !== identifier) clearCookies(CHATWOOT_COOKIE);
}

/**
 * Opens the chat window. False when the chat is not ready or not shown on this page. `topic`, when
 * given, is set on the conversation (`topic`), so support sees what it is about: the widget has no
 * way to type a first message for the person.
 */
export function openSupportChat(topic?: string): boolean {
  const chat = window.$chatwoot;
  if (!openable || !chat) return false;
  if (topic) chat.setConversationCustomAttributes?.({ topic });
  chat.toggle("open");
  return true;
}
