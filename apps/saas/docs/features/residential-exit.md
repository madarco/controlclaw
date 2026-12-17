# Residential exit

Some sites will not talk to a datacenter. Your agents run on one, so for those sites you can send
their traffic out through an ordinary home connection instead, per site, on **Firewall → Egress**.

The connection is passed through untouched: your agent's browser opens its own encrypted session
and that is what reaches the site, handshake and all. Nothing in between can read it.

There are two ways to get one.

| | **ControlClaw residential (included)** | **Your own proxy account** |
| --- | --- | --- |
| Set-up | Nothing. Pick it. | Paste the account's host, port and credential |
| Billed | Your ControlClaw bill, prepaid | That provider bills you |
| Who carries the traffic | ControlClaw, then Apify's residential network | That provider |
| What ControlClaw can see | The site, the time and the amount. Never the content | Nothing at all |

Most of this page is about the first one. Everything it says about the exit itself is true of
both; what differs is who you pay and who can see the outside of the envelope, and
[Your own provider account](#your-own-provider-account) covers that path.

## What it costs

Every plan includes **1 GB of residential data a month**. It resets on the 1st, at midnight UTC,
whatever your billing date is.

Past that, you buy data **up front**, in packs, at **$12 a gigabyte** (since November 2026; it was $8, what Apify charges us).
There is no margin on it and no bill after the fact. Bought data does not expire and is not touched
until the month's included gigabyte is gone, so a pack bought in March still leaves April's
gigabyte to use first.

When both run out, rules set to this exit **stop working**. They do not quietly go back to your
firewall's own address. That would put a datacenter IP on the site you were trying to look
ordinary to, which is worse than failing. Your agents see the connection close and the Activity
feed says why.

## What we can see

Worth reading once, because it is the honest trade against using your own account.

ControlClaw's relay is a plain tunnel. It holds no certificate your boxes trust and never opens
your agent's session, so the content is not available to it. Not switched off, not retained
somewhere. Not available. What it does handle is the outside of the envelope: **which site and
port an agent asked for, when, and how many bytes moved.**

Of that, the only thing written down is the part the bill needs: your organization, a byte count
and an hour. There is no per-site log. Those rows are deleted after 90 days.

Two rules keep this from drifting:

- The exit **refuses plain HTTP**. A request to port 80 is turned away, and a tunnel that does not
  begin with an encrypted handshake is closed before anything is forwarded.
- Anything beyond the sites you marked residential never goes near it. Your control channel, your
  backups and your tailnet are matched before any rule and can never be routed this way.

If you would rather ControlClaw saw none of it, connect your own provider account on the same
card. Then we see nothing, and that provider sees what is described above.

One thing neither option fixes: the **name lookup** still happens at your firewall and leaves from
its datacenter address. The connection goes out through the residential network; the DNS query
that found the address did not.

## Turning it on

On **Firewall → Egress**, the Exit card offers **ControlClaw residential (included)**. Pick it and
confirm with the six-digit code your firewall sends to a channel you have approved. That is the
same confirmation any firewall change needs once someone is approved to talk to your agents. Before
anyone is, it applies straight away.

Nothing is sent through it yet. The exit is where traffic *can* leave from; you still choose which
sites use it, per rule, with the **Exit** column. Keep that list short: a rule on this exit is a
rule with no request filtering, no AI review, no content rules and no website-login password swap,
because none of those are possible on a connection nobody can read. The console says so where it
matters: an (i) next to the Exit card's "Through …" line (hover it, or tap it on a phone), a
**Not inspected** notice in the Connect dialog and in the rule editor when you pick home internet,
and a **Not inspected** badge on each such rule in Security rules and on Firewall → Egress.
Website rules still decide which sites go this way, and each connection is still recorded (the site
and the bytes).

**Each agent gets its own address** by default, so two agents do not look like the same visitor.
Which agent gets which is decided on your firewall, from a secret generated there, so neither
ControlClaw nor an agent box can work out, or choose, where a given agent appears from.

## Choosing a country

The Exit card has a **Country**. Leave it on *Any* and the provider puts each connection wherever
it has someone online. Pick one and every residential rule comes out there instead. That matters
when a site shows different prices, different stock, or a different site altogether depending on
where it thinks you are.

One rule can differ from the rest. The **Come out in** box next to a rule's Residential badge
starts on your default and says what that default is. Change it and only that rule moves. Your
agents keep their own addresses either way, so two agents in the same country still look like two
visitors.

Changing the default asks for a confirmation code, because it travels on the same firewall change
as the account's own settings. Changing one rule does not. The code is there for changes that
could weaken what your firewall promises — a credential, or where the exit points — and a country
is not one of those. That traffic is already relayed, already uninspected, and already leaving
through the exit you approved; which country it surfaces in changes nothing about who can see it.
So a rule's country is an ordinary edit, like the domain next to it.

Your firewall tries the new country as soon as it is confirmed, and the card says what address the
world saw and which country it is in. Read that second part. A provider with nobody online in the
country you asked for will sometimes refuse the connection and will sometimes hand over an address
from somewhere else, and only the card tells those apart. When what comes back does not match what
you asked for, it says so.

Now and then the card says it is reachable but cannot show the address. That means the tunnel
opened and the service we ask "what address is this" would not answer, usually because it is rate
limiting. The exit is fine; only the address is unknown, and the next check normally has it.

If you were already using the included exit before countries existed, there is nothing to do. The
first time you pick one, your firewall is told the new shape of its own credential along with it.
That needs the usual confirmation code, keeps the credential and your balance, and is the only
thing you will notice.

When a country cannot be served, the rules using it **stop working** rather than quietly coming
out somewhere else, and the Activity line says which country nobody answered in. Not every
provider sells every country, and a small one can be empty at three in the morning and fine by
lunchtime.

The name lookup is the same exception as ever. It happens at your firewall, in Germany. A site
that decides what to serve from the DNS resolver rather than from the connection still sees a
German one.

## Buying more

The Exit card shows what is left, and a **Buy more data** button next to **Connect a residential
proxy** (or next to **Check** once connected) offers 5, 25 or 100 GB. Only an owner or admin sees
it. The **Home-internet data** band says how much is included a month; **How it works** under the bar covers the price, and one line under it says what ControlClaw can see (which sites, how much data, never the content). Payment is a normal Stripe checkout; the data lands on your balance as soon as it
clears, and an agent that was stopped starts working again within a minute.

The bar can lag a minute or so behind a busy agent, because usage is reported in batches. The limit
itself is live: the last stretch of a tunnel is cut the moment the balance reaches zero, not after
it has gone past.

## Your own provider account

If you already have an account with a residential provider, or you would rather ControlClaw saw
nothing at all, connect it on the same card instead. There are presets for Apify, Bright Data,
Oxylabs, Decodo and IPRoyal, and "another provider" for anything that speaks HTTP CONNECT or
SOCKS5 with a username and password.

A preset only fills in the host, the port and the shape of the username. Every field stays
editable, because providers change these without telling anyone and you should not have to wait
for us. If a provider starts refusing a credential that used to work, the username template on the
card is the first thing to look at.

Not every provider has a user name. Apify identifies the account by the proxy password alone and
uses the user name field for the group and the country, so the dialog does not ask for one. The
same is true of any template you edit to stop using `{username}`.

Paste the credential, confirm with the six-digit code, and your firewall opens one connection
through the account and reports back **what address the world saw, and which country it is in**.
That is the quickest way to know the credential is right, and it is the number on the card from
then on.

Countries work the same way as on the included exit. Each provider spells the option its own way
in the username, `country-US` for Apify, `-country-us` for Bright Data, `-cc-US` for Oxylabs, and
the preset already has the right one. If yours is not in the list, put `{country}` where the
provider documents it, or `{country_lc}` for a provider that wants lower case, and the Country box
appears.

The password goes straight to your firewall and stays there. ControlClaw keeps the provider's name
and the first few characters of the username, and never the password.

### What it costs

Whatever that provider charges you, billed by them. ControlClaw meters nothing here.

Because a loop in an agent is a bill rather than just a mess, a new account gets a **5 GB monthly
cap**, which you can raise, lower or remove. At the cap, sites on residential rules stop working
and say why. The count resets on the 1st.

### Two things the console will refuse

Rather than let you find out later:

- a residential exit on a rule that **blocks** or **asks first**. Relaying a blocked domain would
  undo the block.
- a residential rule over a domain where your firewall **swaps in one of your keys**. The swap
  cannot happen inside a connection your firewall cannot read, so the agent's call would go out
  holding a placeholder and fail.

A rule you set to residential has its AI review switched off, and the console says so.

## Worth knowing

- **Replacing the credential.** The Exit card's **Replace credential** hands your firewall a fresh
  token and tells the relay to refuse the old one. It needs a confirmation code like any other
  exit change. Your balance is not affected.
- **A rebuilt firewall** has no exit until you connect one again: the credential lives in the
  firewall's encrypted store and nowhere else, so a rebuild cannot carry it over.
- **Changing plan** keeps your bought data and moves the included gigabyte to the new plan's
  figure. **Cancelling** takes the included gigabyte away; bought data stays until it is spent.
- **Removing the exit** stops every rule that used it. The console says which ones, and those
  rules go back to leaving from your firewall so they keep working and are inspected again.
- **A country the credential cannot carry.** If you edit the username template and remove the
  country part while a country is still chosen, rules stop rather than coming out somewhere
  unannounced. The Activity line says so.
- **The key check happens when you write the rule.** Make a residential rule for a domain and
  *later* connect a model provider or channel whose key that domain uses, and the console does not
  go back and stop you. Calls to it will fail and the Activity line will say so; move the rule back
  to your firewall if that happens.
- **A long-running connection is counted when it ends**, or every 64 MB, whichever comes first. A
  download still in progress has not been counted yet.
- **CAPTCHAs still exist.** A residential address makes you look ordinary, not human. Signing in by
  hand once from the Browser tab, so the agent inherits a session the site already trusts, still
  works better than anything else. See [agent-browser.md](agent-browser.md).

## How it works underneath

Your firewall opens a `CONNECT` to a relay ControlClaw runs, authenticating with a token minted
for your organization alone. The relay checks that token, checks what your organization has left,
opens its own `CONNECT` to Apify's residential pool on ControlClaw's account, and copies bytes
between the two. Your agent's handshake passes through both hops unchanged.

The token is minted by the control plane and handed to your firewall inside the encrypted half of
one command, the same path a provider key takes. ControlClaw's database keeps the token's id and
its last six characters, never the token. The relay verifies it with a shared secret and no
lookup, so it keeps serving traffic it already has a balance for even if the control plane is
briefly unreachable; an organization it has never heard of is refused until it can ask.

Whatever happens behind it, the relay answers your firewall's `CONNECT` — with a tunnel or with a
reason. It never leaves the connection open and silent, because a firewall waiting on a relay that
will not speak is indistinguishable, from the agent's side, from a site that is slow.

Usage goes the other way in batches every twenty seconds and on close, each batch carrying its own
key so a reply that goes missing is retried and counted once. The reply is what your organization
has left, and that number is the relay's whole authority to carry anything.

The design and the rest of the exit are in
[`docs/plans/residential-exit.md`](../../../../docs/plans/residential-exit.md). The relay is
[`packages/exit-relay`](../../../../packages/exit-relay/README.md).
