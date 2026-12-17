# Organization settings

**Settings → Organization** (`/settings/organization`) is where an organization gets its name.
Signup names a new organization after the owner's email address; this page is how it becomes
"Acme Inc". It is in the account menu (top right), between Account and Staff.

## Who can do what

| Role   | Sees the page | Renames |
| ------ | :-----------: | :-----: |
| Owner  |       ✅       |    ✅    |
| Admin  |       ✅       |    ✅    |
| Member |       ✅       |    —    |

A member gets the same page with the field disabled and a line saying only an owner or admin can
change the name. Admins can rename because the name is a label: it changes nobody's access, and the
slug and every link stay the same. The permission is `renameOrganization` in `lib/permissions.ts`;
the older `manageOrganization` (owner only) is untouched.

Under the name the page shows your role, the plan and the date the organization was created.

## Rules for the name

- Leading and trailing spaces are dropped.
- 2 to 60 characters after that: the same limits as **Create organization** in the switcher. Both
  use `organizationNameSchema` in `app/(iam)/lib/organizations.schema.ts`.
- Names do not have to be unique. Two organizations can both be called "Acme".
- Saving the name it already has does nothing and records nothing.

## What changes after a save

- **The sidebar switcher and the header** show the new name straight away. They are rendered by the
  console layout on the server, and the page calls `router.refresh()` after saving, so there is no
  full reload.
- **Other people's open tabs** pick it up on their next navigation. The name is not in the session
  cookie, so there is no five-minute cache delay like there is for a role change.
- **Emails** (invitations, AI usage, firewall restore, support access) read the name when they are
  sent, so every email after the save uses it.
- **The slug does not change.** Nothing in a URL or an invitation link depends on the name.
- **Activity** gets an `iam.organization.renamed` row, "Renamed the organization to …", with the old
  and new names in its payload and the person who did it as the actor.

## Where it lives

| Path                                               | What                                             |
| -------------------------------------------------- | ------------------------------------------------ |
| `app/(user)/settings/organization/page.tsx`        | The route; loads the organization and your role  |
| `app/(iam)/components/OrganizationSettings.tsx`    | The page (demo: `/demo/organization-settings`)   |
| `app/(iam)/lib/organization-settings.server.ts`    | `getOrganizationSettings`, `renameOrganization`  |
| `app/(iam)/lib/organizations.rpc.ts`               | `organizations.rename`                           |
| `app/(iam)/lib/organization-settings.e2e.test.ts`  | DB-backed test for the server path               |

## Gotchas

- **Only the active organization can be renamed.** `organizations.rename` takes a name and nothing
  else; the organization and the role both come from the session. To rename another organization,
  switch to it first.
- The rename is a plain update of `organization.name`, not Better Auth's `updateOrganization`. The
  role check is ours (`renameOrganization`), the same as every other procedure, and Better Auth
  keeps nothing about the name in the session.
