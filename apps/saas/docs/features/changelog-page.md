# The public changelog

`/changelog` lists ControlClaw's releases, newest first, 20 to a page: the newest on `/changelog`,
older ones on `/changelog/page/2`, `/changelog/page/3` and on, with Newer / Older links and page
numbers at the bottom. `/changelog/page/1` redirects to `/changelog`; a page past the last is a 404.
The pages are public (no session, no redirect to `/login`) and use the homepage's nav and footer.
`/changelog/feed.xml` is an Atom feed of the newest 20 releases.

Each release shows its version, its date, a Major / Minor / Patch badge, and its change sentences.

## Links to one release

`/changelog#v1-4-3` is the link to release 1.4.3, wherever it is. The feed uses it. A release moves
to a later page as newer ones are added, so each page carries a small script with the page of every
version: when the `#v…` in the address is a release on another page, it replaces the address with
that page and the same anchor (`/changelog/page/3#v1-4-3`). The fragment never reaches the server,
so this needs JavaScript; without it the visitor stays on the first page. We chose this over a
page per release because it keeps one kind of URL and needs no extra pages.

## Where the data comes from

`releases.json` at the tip of the production ansible branch: `PROD_ANSIBLE_REPO` on
`PROD_ANSIBLE_BRANCH` (`app/(vm)/lib/ansible-source.ts`), which today is `madarco/controlclaw-ansible`
on `main`. That is the repo and branch secured boxes are pinned to and update from. The test repo
(`controlclaw-ansible-test`) is never read, so a release only appears once it is promoted.

It is read through the GitHub contents API with the same reader and parser as the agent Update
dialogs (`readReleasesFile` in `app/(vm)/lib/releases.server.ts`, `parseReleases` in
`packages/console-ui/src/lib/releases.ts`). `GITHUB_TOKEN` is used when set; the repo is public, so
the read works without it at a lower rate limit.

The badge is the entry's `kind` when the file has one (`major`, `minor` or `patch`), otherwise the
step the version took: `2.0.0` is major, `1.4.0` minor, `1.4.3` patch. An entry with a bad version
or date is skipped rather than failing the page.

## Cache

Every page and the feed are static and regenerated at most once an hour (ISR, `revalidate = 3600`).
The older pages are built from `generateStaticParams` over the page count at build time; a page
that only exists later (new releases pushed the list onto one more page) is rendered on its first
visit and then cached the same way. GitHub is read at build time and then on a regeneration, never
on a visitor's request.

When the read fails (GitHub down, a timeout, a file that is not a list):

- during a regeneration in production the render throws, and Next keeps serving the last page it
  generated, so visitors see the last good list. It tries again on the next request after that;
- at build time, and in development, there is no earlier page, so the page says "Changelog
  unavailable right now" and the feed has no entries. The next successful regeneration replaces it.

## How a release shows up

1. `scripts/release.sh <version> "change" …` in `controlclaw-ansible` adds the entry to
   `releases.json` and tags the commit.
2. That commit is promoted to the production repo's `main` (pushed to the `prod` remote).
3. Within about an hour the page and the feed show it. A new deployment of the app shows it at once.

Change sentences are shown as written, so they must read well to a customer: one short, plain
sentence each, as `release.sh` asks.
