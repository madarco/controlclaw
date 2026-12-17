---
title: Website logins
description: Let agents sign in to websites without ever seeing the password.
---

Open **Settings → Secrets** and scroll to **Website logins**. A login is a username and password for
one or more sites, and the agents allowed to use it.

Website logins need firewall software 1.3.0 or later. On an older firewall the section says
"Update your firewall to use website logins", with a link to the Firewall page.

## Adding a login

Press **Add login**. A page on your organization's firewall opens in a new tab. Fill in:

- **Name**: what you and your agents call it, for example "GitHub (ops account)".
- **Sites**: the host names the password may be sent to, one per line. `*.example.com` covers every
  subdomain of `example.com`, but not `example.com` itself.
- **Sign-in page**: the page with the password field, exactly as it shows in the address bar, for
  example `https://github.com/login`. It has to be an `https` address. The password is only put
  into the sign-in request of that page, so a login cannot be saved without it (HTTP Basic and
  "Typed into the page" logins do not need it).
- **Username** and **Password**.
- **Agents that may use it.**
- **How the site takes the password**: **A sign-in form** (most sites) or **HTTP Basic** (sites and
  APIs that ask for the user name and password in a browser prompt or an `Authorization` header).
- **Extra sign-in addresses** (optional): see [Where the password is put in](#where-the-password-is-put-in).

The password goes from that page straight to your firewall. The ControlClaw console never receives
it, and nobody can read it back: **Replace password** opens the same page to type a new one.

The page only opens for owners and admins, in a browser that has already been used to open one of
your agents. If it says it could not open, open an agent first from that browser, then try again.

The page has the firewall's header and sidebar (Logs, Content rules, Website logins, Doctor) and
**Back to console**, which returns to this list. **All logins** at the top opens the same list in a
new tab. Three tabs pick how to add logins: **Type it in** (the form above), **Import a CSV** and
**1Password**. Next to them, three short notes say what the agent gets, how two-step codes work and
where the login is changed later.

**Replace password** opens the page for that one login: its name as the title (with a **1Password**
or **Two-step key** label), the same form, and **Read off the sign-in page** below it. The tabs are
not shown there.

On a standalone firewall (no ControlClaw console) the page opens from the panel's **Logins** page,
and **Back to console** and **All logins** go back there. Chat requests (below) need a ControlClaw
console, so a standalone firewall has no request pages.

## When the agent asks for a login

An agent that needs a login it does not have sends you a link in the chat, with a sentence saying
what it is for. Never paste a password into the chat itself.

The link opens ControlClaw (sign in if asked), then the same form as **Add login**, with the site
and the agent filled in. This page shows only the ControlClaw mark, the agent's request with its
sentence, and the form, without the header, the sidebar, the tabs or the notes, and fits a phone.
A request that was already answered or whose 30 minutes are up says so, and asks you to have the
agent send a new link. It works for 30 minutes and only for an owner or admin of the
agent's organization; a member can forward it to one.

When you save, the agent sees that the login is ready, signs in, and sends you a screenshot of the
signed-in page.

### Sites you have to sign in to yourself

For sites that use Google or Microsoft sign-in, a passkey or a CAPTCHA, the agent asks you to sign
it in yourself. The page then shows three steps and two buttons:

1. **Open the agent's browser** opens the site in a new tab of the agent's browser, and the agent's
   screen in a new tab of yours. Sign in there as you normally would.
2. **I have signed it in** records it. The session stays in the agent's browser; no password is
   kept anywhere.

These show in the list as "Signed in by a person". **Sign out and delete** removes the agent's
cookies and stored data for that site, which signs it out. If the agent's browser cannot be reached
at that moment, the login stays in the list so you can try again.

If you signed in with Google or Microsoft, the agent's browser also stays signed in to that Google
or Microsoft account, and deleting the login does not change that: the agent could press "Sign in
with Google" again. Use an account made for the agent, or sign it out of that account in the
agent's browser (its Screen).

While you sign in, the agent can see its own screen. Password fields show dots, but anything else
you type there, such as an email address, is visible to it.

## Two-step codes

If a site asks for a code from an authenticator app, paste the key it shows under "can't scan the
code?" (or the `otpauth://` link) in **Two-step key**. Your firewall then makes the codes, and the
agent asks for the current one when the site wants it. The agent sees each code, which lasts about
30 seconds and is no use without the password. Activity records every time it reads one.

## How an agent uses it

The agent asks the firewall for the login and gets the username and a stand-in for the password: a
random string with the same length and the same kinds of characters. It types both into the sign-in
form. When the form is sent, your firewall replaces the stand-in with the real password, but only
in the sign-in request, on the login's own sites. The agent, its screenshots and the AI model only
ever see the stand-in.

If the stand-in is sent to any other site, for example because a web page tricked the agent into
it, the firewall blocks the request and Activity shows "login …: blocked on another site" followed
by the request (hover the row for the full sentence).

### Where the password is put in

A login's sites usually hold more than a sign-in page: on `github.com` anyone signed in can write a
comment or a gist. If the firewall put the password into every request that carries the stand-in,
an agent that a web page had tricked could type the stand-in into such a form and the site would
store the real password where others can read it. So the password is put in only where a sign-in
sends it:

- only over **https**;
- only in a request that has the **exact shape of a browser sign-in**. Everything else that carries
  the stand-in is blocked. The two shapes:
  - **An ordinary form** (`Content-Type: application/x-www-form-urlencoded`, sent with `POST` or
    `PUT`). Every field name is a plain name (letters, digits, `_`, `.`, `-`, at most 64
    characters) and appears once. Exactly one field has the stand-in as its whole value.
  - **A JSON request** (`Content-Type: application/json`). The body is one object, and exactly one
    of its top-level fields is the stand-in and nothing else, for example
    `{"email": "…", "password": "<stand-in>"}`. No name appears twice. The stand-in is written out
    as it is, not in `\u` escapes, and appears nowhere else in the body, also not as a number. The
    firewall puts the password into that field by setting it and writing the JSON out again, so the
    rest of the body reaches the site with the same content, though not always the same spacing.

  In both, the field that holds the stand-in has to be **the password field**: the one the sign-in
  form has, where your firewall read the form off the sign-in page; otherwise a field named like a
  password (`password`, `pwd`, `pass`, `passwd`, `user_password`, `j_password`, `wpPassword`, …).
  The body is at most 64 KB, has at most 200 fields, and JSON is at most 8 levels deep.

  Not accepted, ever: a file-upload form (`multipart/form-data`), XML, plain text, any other
  content type or none, two `Content-Type` lines, a field name with `[` `]`, a space or an encoded
  character in it, the same name twice, the stand-in inside a longer text or in two places, the
  stand-in deeper inside JSON or in a list, the stand-in in the address or in a header, and a
  request that asks the site to run it as another kind of request (a `_method` field or an
  `X-HTTP-Method-Override` header);
- and only in a request to one of these addresses:
  - the **Sign-in page** itself: the same site, the same path and exactly the same query. A page
    saved with no query (`/wp-login.php`) takes a request with no `?`. A page saved with one
    (`/w/index.php?title=Special:UserLogin`) takes exactly that query: nothing added, nothing
    twice. The form itself may not carry one of those query names with another value. Other pages
    in the same folder do not count. On a site that routes every page through one file
    (`index.php?…`), copy the query too. The top page of a site (`/`) is not accepted as a
    sign-in page;
  - an address your firewall **read off the sign-in page and you allowed**. Many sites post the
    password to another address than the page (GitHub's `/login` posts to `/session`). The first
    time the agent opens the sign-in page, your firewall reads where its sign-in form sends the
    password and lists that on the firewall page under **Read off the sign-in page**. It is not
    used until you tick it and press **Save sign-in settings**. Tick one only if you recognise it
    as where that site's sign-in form sends the password. Up to five per login. One that has not
    been on the sign-in page for 30 days is no longer used, and the firewall page says so next to
    it; it is used again, with your tick, once the agent opens the sign-in page and it is still
    there;
  - an **Extra sign-in address** you typed;
  - Google's sign-in (`accounts.google.com/v3/signin/…`), which is built in because that page has
    no form to read. It has its own exact shape (Google's `f.req` form field, as Google's page
    sends it) and takes no other. If Google changes how its page signs in, the sign-in is blocked
    with "did not look like this site's sign-in" until your firewall is updated; **Typed into the
    page** works on Google in the meantime.
- A login saved as **HTTP Basic** gets the password in the `Authorization: Basic` header, as the
  whole password, on any page of its sites, and nowhere else.

Anything else that carries the stand-in to the login's own sites is blocked. Activity shows the
row under **Website logins** with the reason, and the whole sentence when you hover it:

| Activity says | What it means | What to do |
| --- | --- | --- |
| blocked, sign-in address no longer used | You allowed this address, but it has not been on the sign-in page for 30 days. | Have the agent open the sign-in page again. If the site changed its sign-in, open the login on the firewall page. |
| blocked, sign-in address not allowed yet | Your firewall read this address off the sign-in page. | Open the login (**Replace password** opens the firewall page), tick the address, **Save sign-in settings**, and have the agent sign in again. |
| blocked, not on its sign-in page | The request went somewhere else on the site, or the stand-in was not in a form. | If this request is the sign-in, correct **Sign-in page** or add the address under **Extra sign-in addresses**. If the reason mentions HTTP Basic, save the login as **HTTP Basic**. Otherwise the agent tried to put the password somewhere it should not go. |
| blocked, did not look like this site's sign-in | The request went to a sign-in address, but it was not an ordinary sign-in form: the stand-in was not alone in one field, or the site sends its sign-in in a way your firewall does not know. | Have the agent type only the stand-in into the password field. If it did, save the login again as **Typed into the page**, or sign the agent in yourself. |
| blocked, it has no sign-in page | The login has no sign-in page your firewall can read. | Add one on the firewall page. |
| blocked, not https | The request was plain http. | Use the site's https address. |

**Expect the first sign-in with a new login to be blocked once** on sites that post the password
to another address than the page: the address has to be read first, and you have to allow it. The
agent is told this and tells you. Sites whose form posts back to the sign-in page itself work at
once.

**Extra sign-in addresses** are one per line, and each is one exact address. `/session` is that
path on the sign-in page's own site. To name another of the login's sites, write it first:
`api.example.com/v1/auth/login`. A query (`/index.php?route=account/login`) has to be on the
request too, exactly. An address written with `/*` at its end (`/auth/*`) covers everything under
it: the password may then be sent to any page there, so use it only when the sign-in address
changes every time, and never for a folder where people can post. `/` and `/*`, the top page of a
site and the whole site, are not accepted. A path or query the firewall would not match (a
backslash, `;`, `#`, `..`, a doubled or encoded slash, a query name with `[` in it) is refused
when you save, with the reason.

An extra address does not make a general API address work. It is still a sign-in address: the
password goes only into a field named like a password, of an ordinary form or as a top-level field
of a JSON request. A JSON sign-in has to send the password in such a top-level field.

**Add only an address that does nothing but sign in.** On an address that also does other things
(a general API or a GraphQL endpoint), an agent that was tricked could send your password there in
a field named like a password, and the site would do with it whatever that request asks. The
firewall page shows this warning next to the field.

Some sign-ins do not work with a saved login at all, whatever you add:

- forms whose fields are named with brackets, such as `user[password]` (Rails and Devise, some PHP
  sites);
- file-upload forms (`multipart/form-data`);
- a password field with an unusual name (`pin`, `pw`) on a sign-in page your firewall could not
  read the form from;
- JSON with the password inside another object, XML and SOAP.

For those, save the login as **Typed into the page** (see
[Sites that scramble the password](#sites-that-scramble-the-password)).

**Logins without a sign-in page** are marked "Needs a sign-in page" in the list, and agents are
told they cannot use them yet. Logins imported from a CSV or read from 1Password often start like
this, because password managers store the site's home page, not its sign-in page. **Add sign-in
page** (or **Sign-in settings** on a 1Password login) opens the firewall page, where the sign-in
page is saved without retyping the password. For a 1Password login, the page you set here is kept
over what 1Password says.

What your firewall will not offer from a page: a form with no user name or email field, a form
that looks like a sign-up or a change of password (two password fields, a "new password" field,
more than two fields to type in, a field to confirm or repeat something, "register", "signup" or
"join" in its address or name), a form sent with GET, an address that is not https or not on the
login's sites, the top page of a site, and anything on a page that sets `<base href>`. Pages over
256 KB are not read. The page is read only when the agent opens it at the saved address: with a
different query (`/login?return_to=…` for a page saved as `/login`) it is not read.

When an agent asks for a login in a chat and names a sign-in page, the firewall page shows that
address as "The agent suggests", with a button to take it over. It is not filled in for you: the
sign-in page decides where your password may be sent, so check it first.

Site names with letters outside a to z (`bücher.example`) are stored and compared in their
`xn--` form.

The sign-in-page rule does not apply to **Typed into the page** logins: there the firewall types
the real password into the focused field after checking that the page is on one of the login's
sites, and what the page then does with it is the page's business (see
[Sites that scramble the password](#sites-that-scramble-the-password)).

A PIN or a password shorter than 8 characters has a stand-in that can turn up in a page's own
requests by chance, so for those a request outside the sign-in is not blocked: the stand-in is just
left as it is.

Activity → **Network** shows everything that happens to a login under **Website logins**: each time
one is added, replaced, handed to an agent or deleted, and the request the password went into,
which reads "login …: password put in by the firewall" followed by the request. Next to
**Website logins** the row keeps what decided the request: the rule that allowed it, or
"tripwire". Type "website logins" in the search box to see only these rows.

The [AI review](ai-firewall-review.md) is told when the firewall put a saved password into a
sign-in, so a normal sign-in is not reported as credential misuse. A blocked stand-in still is.

## Importing from a password manager

On the **Add login** page, open the **Import a CSV** tab and pick a CSV export from 1Password,
Bitwarden or Chrome. The file is read in that page and sent only to your firewall. The page says how
many logins it found and how many rows it skips; tick the agents that get them and press **Import**.
Each row becomes a login for the site in its URL. Rows without
a password or a URL are skipped, and so are Bitwarden notes and cards. Delete the CSV afterwards:
it holds every password in plain text.

## Logins from 1Password

Your agents can use the logins in a 1Password vault without you copying them over.

1. In 1Password (Business or Teams), create a **service account** with read access to a vault made
   for your agents. Do not give it your personal or shared vaults: the agents get every login in
   the vaults you choose.
2. On the **Add login** page, open the **1Password** tab, paste the service account's token
   (`ops_...`), press **Find vaults**, tick the vaults and the agents that get them, and press
   **Connect**. The tab then shows the vaults, the agents, how many logins were read and when.

The token stays on your firewall; ControlClaw never receives it. The firewall reads the vaults right
away and then every hour (or when you press **Read now**), and their logins show in the list with a **1Password** label. They
work exactly like the others, two-step keys included. To change one, change it in 1Password; to
stop, press **Disconnect**, which removes those logins from your firewall and forgets the token.

If 1Password cannot be reached, the logins from the last read keep working and the list says why.
Each read uses 1Password's rate limit for service accounts: one call per vault, plus one for each
login that changed since the last read. A firewall holds at most 1000 logins; if a vault has more,
the list says how many were read.

## Sites that scramble the password

Some sites (some banks, some game stores) scramble the password in the page before sending it, so
the stand-in is what gets scrambled and the site turns it down. For those, choose **Typed into the
page** under **How the agent signs in**. The agent then clicks into the password field and asks for
the password to be typed there; ControlClaw types it on the agent's computer, only when the page
belongs to one of the login's sites.

This is weaker than the standard way: once typed, the password is in the page, and the agent could
read it from there. Switching an existing login to it from **Edit access** needs a six-digit code.

## Changing and deleting

- **Edit access** changes the name, the sites and the agents. Adding a site or an agent needs a
  six-digit code sent to an approved channel; removing one does not.
- **Delete** takes effect at once. The stand-in stops working on the next request.
- **Replace password** opens the firewall page. The sign-in page, the kind (form or HTTP Basic),
  the extra sign-in addresses and the addresses read off the sign-in page are changed there too,
  with **Save sign-in settings** (no password needed). Changing the sign-in page forgets what was
  read off the old one.

## What does not work yet

- **Codes sent by text message or email.** Only authenticator-app codes can be made by the firewall.
- A chat request is kept in the firewall's memory only: if the firewall restarts within the 30
  minutes, the agent has to send a new link.

## Good to know

- The firewall only looks at requests. A stand-in sent inside a WebSocket message is neither
  replaced nor blocked: the site gets the stand-in, never the password.
- Sign-ins that are not an ordinary form or flat JSON are not supported: XML or SOAP, file-upload
  forms, forms whose fields are named with brackets (`user[password]`, as Rails and some PHP sites
  do), a password field with a name that does not look like one on a page your firewall could not
  read the form from, JSON with the password nested inside another object. For those sites use
  **Typed into the page**.
- A password sent in the address (`?password=…`) is never put in. There is no setting for it.
- A site that asks for the password again later (a "confirm your password" page) is blocked unless
  you add its address.
- A sign-in page saved with extra query values (`/login?return_to=…`) only matches requests that
  carry the same values. Save the address without them.
- A login for `*.example.com` trusts every subdomain, including ones other people can publish to
  (for example `*.github.io`). List the exact sign-in host where you can.
- Whatever runs on the login's own site sees the password, exactly as it would for a person.
- Logins are part of your firewall's encrypted backup. A firewall rebuilt without a backup forgets
  them, and they have to be added again.
