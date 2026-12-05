# Third-party notices

ControlClaw is licensed under the GNU Affero General Public License v3.0 only (`LICENSE`), except for
the parts below, which keep their own licences or belong to their owners.

## Fonts

`apps/saas/assets/fonts`: Inter, Instrument Serif and JetBrains Mono, under the SIL Open Font
License 1.1. The licence texts are beside the fonts (`*-OFL.txt`).

## UI components

- **shadcn/ui** (MIT, https://ui.shadcn.com): the components in `packages/console-ui/src/ui` and
  `apps/saas/components/ui` started from shadcn/ui's, and were changed since.
- **Magic UI** (MIT, https://magicui.design): `apps/saas/components/magicui`.

## Connector catalog and logos

- `apps/saas/app/(integrations)/lib/connector-*.json` and `packages/console-ui/src/lib/connector-catalog.json` are generated
  from the pinned OpenConnector runtime (https://github.com/oomol-lab/open-connector, the
  OpenConnector License, a modified Apache License 2.0). Its provider names, metadata, scopes and
  links are there only to identify the services they connect to.
- The app logos (`packages/console-ui/connector-icons`, served under `/connector-icons`) are each
  provider's own logo, as OOMOL's public catalog publishes them. They are trademarks of their owners,
  used only to identify those services. This licence grants no right to them.

## Test data

- `apps/saas/app/(mitm)/lib/__fixtures__/derpmap-*.json`: a copy of Tailscale's public DERP map.
- `apps/saas/app/(mitm)/lib/__fixtures__/rdap/`: answers of RIPE's public RDAP service.
- The Twilio signature tests in `rust/` use the example request of Twilio's documentation.

## Names

ControlClaw, OpenClaw and the names and logos of the services ControlClaw connects to (Telegram,
Slack, Google, Twilio, Hetzner and others) are trademarks of their owners.
