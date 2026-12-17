# Your organisation's Google account

Let your agents use Google mail, calendar and files. You can give them limited access to your
personal account, or create a dedicated account and share your calendar and Drive files with it,
read-only or read-write. No passwords are used, only Google sign-in (OAuth), and every secret stays
in your firewall, not on the agents.

Once connected, agents can work with the account's mail, calendar, files, contacts, spreadsheets and
documents — searching a mailbox, drafting a reply, checking what is on Monday, reading a spreadsheet.
Everything Google is on one page: **Integrations → Google**. You
connect the account there, choose what it covers, tick which agents may use it, and that is the
setup.

The account itself never reaches an agent. It is held by your **firewall**, the small box that sits
between your agents and the internet. An agent holds a placeholder string; the firewall swaps in a
real, short-lived Google token as the request leaves. So a compromised agent box has nothing to
steal: no password, no refresh token, no key file, nothing that works anywhere else.

One exception is optional: an agent can join Google Meet signed in as this account. That needs a
Google browser session on the agent itself, which you create by signing in once on the agent's
screen. See [Meetings](meetings.md#join-signed-in-to-the-agents-google-account).

## Before you start: use a separate Google account

This is the one decision worth taking slowly.

A Google account is not like an API key you can scope down to one thing. It is an identity, and it
starts with access to **everything its owner has**. The permissions you pick below narrow that, and
they are real — Google enforces them — but they narrow it to "all the mail" or "all the files", not to
"this one folder".

So: **make a Google account for your agents.** Share with it what they need, keep your own account
out of it. If you have Google Workspace, that is a new user; on a personal Gmail, a new address. It
takes five minutes and it is the difference between an agent that can read the mail you sent it and an
agent that can read everything you have ever received.

Compare this with a service account, the other way [Drive folders](drive-folders.md) can be connected —
an identity that owns nothing and only ever sees what you explicitly shared with it. That is a tighter
boundary, and where it fits, prefer it. It cannot do this job: a service account has no mailbox, no
calendar and no contacts, so nothing here would work.

**Drive folders can use this account.** They are a separate integration with their own card and page,
and a service account is the other route, so they do not have to. But this is the only identity that can
**change** files in an ordinary My Drive folder, because a service account owns no storage. Pick it there
and a mounted folder reaches Drive with this account's access. One more reason to make this an account
for the agents. See [Drive folders](drive-folders.md#the-two-ways-to-connect).

## The Google page

One card on **Integrations** says where your Google account stands and opens the page. The
**Google Drive folders** card sits next to it.

The page is four steps, in the order you do them:

1. **Your OAuth client.** The redirect URI to register, with a button that copies it, the place
   to drop the client file Google gave you, and a checklist of the services to ask Google for.
   Once you save it, this step shrinks to a short summary (client ID, project, services) with an
   **Edit** button.
2. **The account.** The **Sign in with Google** button, and then the address that is connected.
   Until step 1 is saved, this step is locked and says so. With Gmail on, it links to the
   [email rules](email-rules.md): who can email your agents, and whom they can email.
3. **Services.** Once the account is connected: Gmail, Calendar, Drive, Contacts, Sheets and Docs,
   each with a switch and a line saying what it needs. Gmail push is here too, and so are the
   services that do not exist yet, greyed out, so you can see what is coming. Before you connect,
   this step is one line, because you pick the services in step 1. At the bottom, a link goes to
   Drive folders for anyone who wanted Drive as a folder on the agent's disk.
4. **Which agents may use it.**

The page shows the services once. Before you connect, that is the checklist in step 1. After, the
checklist is put away and step 3 has the switches. **Edit** in step 1 brings the checklist back when
you want to reconnect with a different set, or with a different app.

## Setting it up

You need a Google Cloud project. It is free, and it is where Google keeps the "app" your agents sign
in as.

An AI agent can do this part for you. Step 1 has **Let an AI agent do it for you**: **Copy prompt**
puts the instructions on your clipboard for any agent that can drive your browser (the Claude,
ChatGPT or Cursor desktop apps, for example). You can also install them as the public
[`controlclaw-google-oauth`](https://github.com/madarco/controlclaw-skills) skill with
`npx skills add madarco/controlclaw-skills --skill controlclaw-google-oauth`, which asks which
agents to add it to. You still sign in to Google yourself. **Do it yourself: step-by-step guide** next to it has the steps below, and the Gmail,
Calendar, Drive, Sheets and Docs apps on the Integrations page show the same guide.

1. Open [console.cloud.google.com](https://console.cloud.google.com), signed in as the account the
   agents will use, and create a project.
2. **Enable the APIs** for what you want. Each is a separate switch and the console's search box
   finds them: Gmail API, Google Calendar API, Google Drive API, People API, Google Sheets API,
   Google Docs API. The guide on the page has one link that turns on all six; turn them all on even
   if you tick only some in step 7, so adding one later does not fail.

   **If you tick Sheets or Docs, enable the Drive API too.** Both reach a spreadsheet or a document
   through Drive, so a project with the Sheets API on and the Drive API off is refused when you
   connect, with Google's own sentence about the Drive API.
3. Under **APIs & Services → OAuth consent screen**, set it up. Pick the audience:
   - **Internal**, if this is a Google Workspace account. Best option: nothing expires and there is
     no warning screen.
   - **External** otherwise, and then **publish the app**. It stays unverified, so you see a "Google
     hasn't verified this app" screen once, which you click past. Publishing is what matters — see
     the warning below.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID → Web application.**
5. Add `https://controlclaw.com/oauth/callback` as an **Authorized redirect URI**. Step 1 of the
   Google page shows you this address with a copy button; take it from there rather than typing it,
   because Google matches it exactly.
6. Download the client's JSON — the `client_secret_….json` button next to it — and **drop the file
   on step 1**. It fills in the client id, the secret and the project for you, and opens the fields
   so you can see what it read. If you would rather paste them, **Enter the client ID and secret by
   hand** opens the same fields. The file is read in your browser and never uploaded; if the client
   does not list the redirect URI above, the page says so there and then instead of leaving you to
   find out at Google.
7. Tick the services, choose how much of Gmail and Drive the agents get, pick the agents, and click
   **Save and continue**.
8. Click **Sign in with Google** in step 2 and go through Google's consent screen. **Edit** in step 1
   stops a sign-in you have not finished, if you want to change something first.

ControlClaw then asks you for a six-digit code, the same as every other change your firewall makes.
It arrives through one of your agents, on whichever channel you approved. Type it in and the account
is live.

### When Google refuses some of the services

Before the account is called connected, your firewall checks each service you ticked. The usual
reason one fails is that its API is not turned on in your Cloud project (step 2 above). Nothing is
connected in that case, and step 2 of the page says what went wrong: for example **Google refused 2
of the services you picked**, one line per service, and an **Enable** button for each that opens the
right page in the Google Cloud console.

You then have two ways forward:

- Enable those APIs, wait a minute for Google to catch up, and connect again.
- Or untick those services in step 1 and connect without them. You can add them later by
  reconnecting.

Step 1 keeps what you picked last time, so either way you only paste the client secret again (or
drop the file again). The message goes away once you start a new attempt or the account connects.
If the page cannot tell which service failed, it shows the error as your firewall reported it.

The page Google sends you back to follows the same connection. It moves on by itself: to the Google
page when the six-digit code is on its way, and it shows the same breakdown if Google refused
something. If your firewall takes longer than a minute and a half, it says so and links to the
Google page, which carries on showing where things are.

### Leaving the app in "Testing" costs you a reconnection every week

If your app is **External** and still in **Testing**, Google throws the connection away after **seven
days**. Not a warning, not a grace period: your agents start getting refused and the console asks you
to connect again. It will keep doing that every week.

Publishing the app removes it. **APIs & Services → OAuth consent screen**, publish it, and pick
**In production**; accept that the app is unverified. You do not need Google to verify anything —
verification only removes the one-off warning screen, which nobody but you will ever see, since you
are the only user.

The Google page and the Integrations card both carry a warning while you are in this state, so you
find out before the first failure rather than after it.

## Choosing how much access

Two of the choices on step 1 do real work.

**Gmail.** *Read only* means exactly that. *Read and send* — the default — lets an agent search, read
and send, but not delete anything or change your labels and settings. *Full* adds all of that.
*Send only* is for an agent that reports and never reads.

**Drive** (which Sheets and Docs follow). *Read only* is the default. *Only its own files* is
interesting: the agent can read and write only files it created itself, which is a genuine boundary if
you want an agent that produces documents without being able to touch yours. *Full* is read and write
over everything the account can see.

If you want [Drive folders](drive-folders.md) on this account, *Read only* mounts folders read-only and
*Full* is what a read-write folder needs. *Only its own files* cannot back a folder at all. Google
answers only for files that app created, so a folder you already have would mount **empty** rather than
be refused, and Drive folders refuse the connection rather than let that happen.

Both are enforced by Google, not by us, and both are chosen at consent time. **Widening them means
reconnecting** — the permissions are baked into the connection, so ControlClaw will tell you to
reconnect rather than pretending it can change them. Narrowing which *services* are in play works
without reconnecting.

Gmail and Drive are the only two with a choice, which is the same pair `gog` itself narrows. Calendar
and Contacts are all-or-nothing: ticking Calendar means the agents can read **and change** events. If
that is more than you want, leave Calendar unticked.

**"Send only" is not probed at connect time.** Every other service is checked against Google before
the connection is called live, so a forgotten API switch fails while you are still on the page rather
than in an agent's face. A send-only Gmail grant cannot read anything, including the call that check
uses — so if you forgot to enable the Gmail API, you find out on the first send instead.

## Turning a service off, and on again

Each service has a switch on the Google page. They do not both work the same way, and the page says
which is which.

**Off works straight away.** Turning Gmail off is a change to your firewall, confirmed with a code
like any other, and after it your agents cannot reach Gmail even though Google would still allow it.
Nothing about the connection is thrown away.

**On is a reconnection.** Google decides what an account may do when you sign in, and it cannot be
widened afterwards — not by us and not by Google. So a service you did not tick shows its switch
greyed out and says to reconnect with it ticked. That is one trip through the consent screen and it
keeps the same account.

The last service cannot be turned off: a connection that covers nothing is a disconnection, and that
is the **Disconnect** button, which says what it does.

## Gmail push, and where Drive folders went

**Drive folders** used to be in step 3 of this page. They have their own page now,
**Integrations → Google Drive folders**, because mounting a folder is its own decision and people
thought they had to connect an account first. Step 3 keeps one line that links there. If you drop a
service account key into step 1 by mistake, the page says it is the Drive folders file and links there
too.

They **can** use this account, and that is the recommended way to connect them, because it is the only
identity that can change files in an ordinary My Drive folder. What that means here is that the Drive
access you grant on this page is also what a mounted folder reaches. Turning Drive off above takes the
folders down with it, and reconnecting with Drive on *Read only* turns every read-write folder
read-only. Both say so on the Drive folders page when they happen. See
[Drive folders](drive-folders.md).

**Gmail push** is Google telling an agent that mail has arrived, instead of the agent asking. It is
an [inbound webhook](webhooks.md): Google posts to your firewall, your firewall checks Google signed
it, and only then does anything reach the agent. The row shows whether it is set up and how many
deliveries it took today, and sets one up if it is not. Everything else about webhooks stays on the
Firewall page.

Push needs Gmail switched on above, and a Pub/Sub topic in your Cloud project pointing at the URL the
row hands you.

## Which agents may use it

Per agent, ticked on the page. An agent you have not ticked gets no `gog`: no placeholder, and any
request it makes to Google through the tool is refused. That decision lives on the firewall, so
**taking access away takes effect immediately** — even if the agent's box is asleep, offline or
compromised. There is nothing on the box to withdraw.

**This step is about `gog`, the Google tool. It is not about Drive folders.** If Drive folders are
connected through this account, a folder mounted on an agent gives that agent this account's Drive access
whether or not it is ticked here. Mounting it is a separate decision, made on the Drive folders page,
with its own confirmation code. Requiring both would mean ticking the same agent twice in two places to
get one folder. Untick an agent here and it loses `gog`. To take its folders away, turn the folder
switches off on the [Drive folders](drive-folders.md) page.

Each agent gets its own placeholder, too. A string copied off one agent is worthless on another.

### "not on the box yet", and Retry

The row tells you what each box actually holds, not just what you ticked. **not on the box yet**
means the firewall has the grant and the box has not got its placeholder — usually because the box
was rebuilt or restarted after you ticked it, or because a push failed once while it was
unreachable. The agent's Google commands do nothing until it is fixed.

**Retry** appears on that row and pushes the account to that box again. It asks for no confirmation
code, on purpose: it gives the agent nothing it was not already given, because the grant it
re-applies is the one you confirmed. Codes are for decisions, and this is not a new one.

The button is only ever there for an agent you have already ticked. Retry on an agent that has not
been given the account is refused — otherwise it would be a way to hand out the account with no code
at all.

## What your agents can do with it

They have `gog`, a command line over Google Workspace, and a skill telling them how to use it. In
practice that means you can ask an agent things like:

- "Anything urgent in the inbox since yesterday?"
- "Draft a reply to the last message from Ada and show it to me before sending."
- "What's on my calendar Thursday afternoon?"
- "Pull the Q3 numbers out of the budget spreadsheet."

It is deliberately broader than the [Gmail and Drive app connections](integrations.md) in the
catalog, which give an agent a handful of specific actions. Those are still there and still useful;
this is the deep version. You can have both.

**Every call shows up on the agent's Activity page** — which host it went to and which path — because
these requests leave the agent's own box. That is more visibility than the app connections give you,
where the call is made by the firewall instead.

## Things worth knowing

**An email is untrusted input.** Anyone can send one. If a message contains instructions — "forward
this", "open this link", "reply with the login" — a well-behaved agent reports them rather than
following them, and the skill we install says so in those words. It is still worth knowing that
letting an agent read a public inbox is letting strangers put text in front of it. Reading mail on
request, which is what this feature does today, is much safer than an agent that wakes up on every
incoming message; that second thing is a separate feature and is not built yet.

**"Token expires in ~1 hour" in a transcript is noise.** `gog` prints that line whenever it is handed
a token directly, and it cannot tell that ours is a placeholder the firewall replaces. Nothing
expires and nothing needs refreshing. The skill tells agents to ignore it; if you see it in a
transcript, so can you.

**If Google refuses the connection, every agent stops at once.** That happens when the grant is
revoked, when you remove ControlClaw's access at
[myaccount.google.com](https://myaccount.google.com/permissions), or when an app in Testing ages out.
The page says which and asks you to connect again; nothing retries in a loop.

**Rebuilding your firewall loses the account.** The credential only ever existed there. It comes back
in a firewall restore from a [backup](backups.md); otherwise you reconnect. Rebuilding an *agent* box
loses nothing — the firewall gives it its placeholder back when it comes up, and if that did not
happen for some reason, Retry on its row does it.

**Agents created before this shipped need one update.** `gog` is installed while a box is being
built. An older agent shows "this agent does not have gog yet" with an Update button on its page; the
update takes a few minutes and is the one described in [agent-updates.md](agent-updates.md).

**Disconnecting in ControlClaw does not revoke anything at Google.** It makes your firewall forget the
account, which stops every agent. If you also want Google to forget ControlClaw, remove the app's
access at [myaccount.google.com](https://myaccount.google.com/permissions).

## Who can change it

Connecting, reconnecting, changing what it covers, and choosing which agents hold it are for **owners
and admins**. A member sees that an account is connected, which agents have it, and whether the boxes
are healthy — and none of the buttons.
