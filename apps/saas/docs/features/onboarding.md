# Onboarding

`/onboarding` is the wizard a new person lands on after sign-up: create the account, configure
the first agent (name, template, channels), save a recovery key, choose a plan, pay. The agent is created only once
the payment is confirmed, by the Stripe webhook and an Inngest job. The draft between steps is
stored on the organization (`organization.metadata.onboarding`, see `lib/onboarding.ts`), so
closing the tab and coming back resumes where you left off.

## The suggested agent name

*Configure agent* opens with a name and a subdomain filled in. Both matter: the name is what the agent
calls itself (its instructions start "You are <name>, a personal assistant"), and the subdomain is its
public address, `<subdomain>.ccl.bot`, which no other agent of any organization may have.

The field first shows the person's own name, as it always did, with "Finding a free name…" under it.
Meanwhile the page calls `onboarding.suggestAgentName`, and the server:

1. Sends the person's name, their email address, and the organization's name (only when it is not
   just the email, which is what sign-up names it) to a small model, `google/gemini-3.1-flash-lite`,
   through our Vercel AI Gateway. It asks only providers that keep no data and do not train on it.
   Nothing else about the person is sent, and none of it is logged.
2. Gets four suggestions back, best first, each a name and a subdomain. The email helps the model
   work out the real first and last name (`marco4@example.com` with "Marco D'Alia"), and a company's
   own domain becomes a company name; a mail provider such as gmail.com does not.
3. Drops any suggestion the form would refuse (characters, length, the reserved `mitm-`, `brain-`
   and pool names), and subdomains under 3 or over 30 characters.
4. Checks the rest against every agent, in order, and returns the first free one. A subdomain created
   five times this week counts as taken too, because Let's Encrypt would refuse it a certificate.
5. When all are taken, asks again with the taken ones listed, three rounds at most.

If the model fails, takes longer than 4 seconds for one call or 8 in all, or never gives a free name,
the server falls back to the person's name, with `-2`, `-3`… added to the subdomain when it is
taken. With no usable name (a Google account that gave only an email) the fields stay as they were.

The answer replaces the fields only if the person has not typed in either of them yet; pressing
Continue also stops it. A saved draft is never replaced, and nothing is asked once the first agent is
configured. Gateway access is the Vercel project's own OIDC token in production, and
`AI_GATEWAY_API_KEY` locally; without either, the fallback is all anyone sees. The prompt and the
loop are in `app/(agents)/lib/agent-name-suggest.ts`.

Only onboarding uses this. *New agent* in the console starts with empty fields, and *Create several*
names each agent after its member.

## The free trial default

The [free trial](billing.md#the-free-trial) is Solo with a Small or Standard agent in the EU. The
wizard asks `onboarding.getTrialOffer` whether this organization would get it. It does when payments
are on, the organization and its owner never had a trial, and no free months come first. Then
*Configure agent* opens on a Small agent in Nuremberg, shown as a **Free trial** card with a "14 days
free" ribbon. If Hetzner says Small is short in Nuremberg, the card uses the next EU city that has it.
If Small is short in every EU city, the card opens on Standard in the EU instead. Only when Standard is
short there too does the step open on the plain *Size and location* section, as before.

Clicking the card, or *Change size or region*, opens the full list of sizes and cities. Small and
Standard carry a "Free trial" tag while the city is in the EU, and picking either keeps the Free trial
card. Any pick outside the trial (Large, or a city outside the EU) drops the ribbon and the green
state, the card says the pick is not part of the trial, and *Use the free trial* puts it back. It keeps
the size when that size is in the trial: Standard in Ashburn becomes Standard in an EU city.
The plan step marks Solo "14-day free trial" when the saved pick fits. Solo is already the
plan the step selects unless a plan was saved before. While Solo with the trial is selected, nobody
pays now, so the step says so: its button reads **Proceed** (not "Continue to payment"), the line under
the title says Stripe asks for a card and charges nothing now, and the rail's last step is "Card
details, No charge for 14 days". Team, a code, or a pick outside the trial bring back the payment
wording.

Onboarding leaves out the console's price note under the lists, because the plan step shows prices.
The rule for what fits is `TRIAL_PLACEMENT` in `app/(vm)/lib/box-sizes.ts`, read by `trialAgentFits`
in `app/(payments)/lib/pricing.ts`, the one Checkout uses.
Every state is at `/demo/agent-sizes`.

## The recovery key step

Between *Configure agent* and *Choose plan* the wizard makes the organization's **recovery key**.
Agents' disks are encrypted, and this key is the way back in if every box is down at once; it also
opens backups. The first agent cannot be built without it, so it comes before payment.

The key is made in the browser and shown once, with *Copy* and *Download*. *Continue* stays off
until the person types *I saved it*. Only the public halves are sent. Going *Back* to this step later
shows "Your recovery key is saved" and the fingerprint, not a new key. The step is skipped (and left
off the rail) when the server says no key is needed, which only happens for unsecured dev agents.

Organizations that paid before this step existed are sitting at "paid" with no agent: their agent was
refused for want of a key. The provisioning screen sends them back to the wizard, which opens on this
step with a *Create my agent* button and no *Back*. Saving the key starts provisioning again. Details
and the server side: [disk encryption](disk-encryption.md#making-the-recovery-key). Every state is at
`/demo/onboarding-recovery-key`.

## The provisioning screen

After the plan step the person lands on `/onboarding/provisioning`. With the free trial it first
shows **Checking your card** until the Stripe webhook has checked the card (one trial per card, and a
hold for the plan's price), then moves on by itself. If the check refused the trial (the card already
had another organization's trial, it could not be checked, or the bank refused the hold), it shows
**Confirm your payment** with the reason, the amount, Pay and continue, and Cancel; nothing is charged
until Pay ([billing.md](billing.md#when-the-trial-is-refused-asked-before-charging)). Cancel goes back
to the plan step. While Stripe is still ending a refused trial it keeps saying **Checking your card**, so no
"pay" screen flashes up and goes. All of it is in [billing.md](billing.md#the-free-trial). The three-item checklist is
not an animation: it follows what the new box reports (account and workspace, server created,
the org's proxy box up), and the current Ansible task shows under the active item.

The screen does not wait for the box. A full build takes three to five minutes, and the box is
not usable the moment it reports `running` anyway, so after fifteen seconds the screen hands over
to the console and the [guided tour](console-tour.md) runs while the rest finishes. The one thing
it waits for is a VM row: until `getProvisioningProgress` stops returning `waiting`, onboarding is
still `paid` rather than `completed` and `/dashboard` would send the person straight back here.

When the optional [ready pool](ready-pool.md) has a matching pair, paid onboarding adopts its
firewall, agent and network, then creates the organization's encryption and identities. The same
progress screen follows setup. An empty pool or failed claim uses the usual cold path for both
boxes and keeps the same agent handle.

Closing the tab is fine. The console shows the same progress on the agent card ("Installing: …"
instead of "OpenClaw status unknown"). If setup fails, the screen says which step failed, with a
link to the console where the agent can be rebuilt.

## The welcome email

Sign-up sends only "Verify your email". The welcome goes to the owner who signed up when the agent
onboarding created is running, the same moment this screen would show it as ready. Its subject is
"Welcome to ControlClaw: <agent> is ready", its button opens the agent in the console, and during a
free trial it says the day the trial ends and that the card is charged after that unless the plan is
cancelled in Billing. Someone who closed the tab gets a link back to the agent this way.

It goes once per organization:

- Sign-up sets `welcomePending` on the onboarding state (`organization.metadata`). Organizations
  made before this change have no flag. They got the old welcome at sign-up, so they get nothing now.
- The box's ready report (`finishVmReady`) sends it when the box that just became `running` is the
  onboarding agent (`vmId` on the onboarding state). It runs last in the report, after the egress
  lockdown.
- A box from the ready pool is `running` before its pair is confirmed, and a failed handoff rebuilds
  it, so nothing goes while the pair is `claimed`, `retiring` or `fallback`. `advancePoolClaim` sends
  it once the pair is `active`.
- A pool box can be running before onboarding has recorded its id, so `provisionOnboardingAgent`
  checks at the end, and again on a later run that finds the agent already recorded.
- All of them go through `claimWelcomeEmail`, which locks the organization row and stamps
  `welcomeSentAt` before the send. Another ready report, an Inngest retry, a rebuild of the same box
  or two callers at once send nothing more. A send that fails is logged and not retried.
- The trial line shows only when `planStateFor` says the plan is in its 14-day trial (free months
  also show as `trialing` in Stripe) and the subscription is not set to cancel. The date is in the
  time zone chosen in onboarding, or UTC.

A failed agent sends nothing. Invited members get no welcome. An invitee's own organization only
sends one if they go through onboarding there themselves. The code is in
`app/(vm)/lib/agent-ready-welcome.server.ts`.

## Test releases without Stripe

Set `ONBOARDING_SKIP_PAYMENT=true` on the server and the wizard drops the payment step:

- The rail drops the payment step (four steps instead of five) and the plan step's button reads "Create my agent"
  instead of "Continue to payment". Prices still show (the static ones if Stripe is not
  configured, since the live lookup fails quietly).
- Pressing the button records the chosen plan as a subscription row with no Stripe customer (the
  same `recordLocalPlan` the plan page uses, see [`billing.md`](billing.md#picking-a-plan)), marks
  the org paid and creates the agent in the same request (the button spins for the ten to thirty
  seconds the Hetzner calls take), then opens the provisioning page, which sees the flow already
  completed. Inngest is not involved.
- The plan chosen still sets the agent allowance (Starter 1, Team 5) because the quota code reads
  the plan slug from the row. Nothing is charged and there is no Stripe customer, so the Billing
  page shows the plan without the portal, invoice and cancel controls.
- If creating the agent fails, the org goes back to the plan step with the error shown under the
  button, so the person can retry.

Turning the flag off later leaves those orgs with a plan but no Stripe subscription. Picking a
plan on Billing sends them to Stripe Checkout, and the subscription it creates takes over their
row.
