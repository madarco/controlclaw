"use client";

import { useAuthWebMcp } from "@/app/(auth)/lib/use-auth-webmcp";
import { billingRules } from "@/lib/billing/rules";

import "../components/auth-shell.css";
import { signIn, signUp, useSession } from "@/lib/auth.client";
import { orpc } from "@/lib/orpc.client";
import { createOnboardingCheckout } from "../lib/onboarding.actions";
import type { OnboardingTemplate, SaveAgentConfigInput } from "../lib/onboarding.schema";

/** The wire types for the two placement fields, so the picker's plain strings are narrowed once. */
type OnboardingSize = SaveAgentConfigInput["size"];
type OnboardingLocation = SaveAgentConfigInput["location"];
// Shared with the console's create-agent modal so both offer exactly the same options.
import { AGENT_TEMPLATES as TEMPLATES, autoSlug } from "@/app/(agents)/lib/agent-templates";
import { useAgentDomainLabel } from "@/app/(agents)/components/AgentDomainProvider";
import { PlacementPicker, type PlacementValue } from "@/app/(agents)/components/PlacementPicker";
import type { PlacementOptions } from "@/app/(agents)/lib/agents.schema";
import { placementFitsTrial, trialPlacement } from "@/app/(agents)/lib/trial-placement";
import { DEFAULT_LOCATION, boxSize, isBoxSizeId, isHetznerLocation, locationInfo } from "@/app/(vm)/lib/box-sizes";
import { Check, Eye, EyeOff, Key, Loader2, ShieldCheck } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Head, Nav } from "../components/OnboardingParts";
import { AuthRail, AuthTopBar } from "../components/AuthShell";
import { SocialSignInButtons, SocialSignInError, useSocialProviders } from "../components/SocialSignIn";
import { OnboardingRecoveryKeyStep } from "../components/OnboardingRecoveryKeyStep";
import { HumanCheckPanel } from "../components/HumanCheck";
import { reportSignupView } from "@/lib/admin/ui";
import { TURNSTILE_TOKEN_HEADER, humanCheckChallenge, type HumanCheckChallenge } from "../lib/human-check.shared";
import { useNewRecoveryKey } from "@/app/(backups)/components/useNewRecoveryKey";
import type { RecoveryKeyRequirement } from "@/app/(backups)/lib/backups.schema";

/* ------------------------------- static data ------------------------------ */

type StepKey = "signup" | "agent" | "recovery" | "plan";
const RAIL_STEPS: Array<{ key: StepKey | "payment"; label: string; desc: string }> = [
  { key: "signup", label: "Create account", desc: "Email or SSO" },
  { key: "agent", label: "Configure agent", desc: "Name & template" },
  { key: "recovery", label: "Recovery key", desc: "Opens your disks and backups" },
  { key: "plan", label: "Choose plan", desc: "Billed monthly" },
  { key: "payment", label: "Payment details", desc: "Secure checkout" },
];

/** The steps this person will see, in order. The recovery step only when the org needs a key. */
function stepsFor(opts: { paymentRequired: boolean; recoveryStep: boolean; trial?: boolean }) {
  return RAIL_STEPS.filter((s) => (s.key !== "payment" || opts.paymentRequired) && (s.key !== "recovery" || opts.recoveryStep)).map((s) =>
    // With the free trial nobody pays now: Checkout only takes the card.
    s.key === "payment" && opts.trial ? { ...s, label: "Card details", desc: "No charge for 14 days" } : s,
  );
}

type PlanName = "Starter" | "Team";
type OnbPlan = {
  id: string;
  name: string;
  planName?: PlanName; // absent for Enterprise (contact sales)
  custom?: boolean;
  popular?: boolean;
  // Fallback headline price (whole-dollar/mo) shown until live Stripe prices load.
  baseMonthly: number;
  baseAnnual: number;
  desc: string;
  feats: string[];
};
// The plans as /pricing sells them (`app/(payments)/lib/pricing.ts`). Headline = what the plan costs
// with its included agents. Monthly only. The numbers are fallbacks until getPlans answers.
const PLANS: OnbPlan[] = [
  {
    // The card's price and description follow the drafted agent (`soloPrice`, `soloDesc` below).
    id: "starter", name: "Solo", planName: "Starter", baseMonthly: 19, baseAnnual: 19,
    desc: "One person, one agent, EU servers.",
    feats: ["No charge for 14 days on a Small or Standard agent, card required", "AI Firewall, approvals, Agent Doctor", "$5 of AI usage to start", "1–2 seats"],
  },
  {
    id: "team", name: "Team", planName: "Team", popular: true, baseMonthly: 99, baseAnnual: 99,
    desc: "Five Standard agents, five people, EU servers.",
    feats: ["5 agents and 5 seats included", "AI Firewall, approvals, Agent Doctor", "$10 of AI usage every month", "Extra seat $10/mo"],
  },
  {
    id: "enterprise", name: "Enterprise", custom: true, baseMonthly: 0, baseAnnual: 0,
    desc: "Your own cloud, your compliance team’s requirements.",
    feats: ["Agents in your own Hetzner or AWS account", "Custom policy engine, your own LLM", "DPA"],
  },
];
const planById = (id: string) => PLANS.find((p) => p.id === id) ?? PLANS[0];

function Rail({ step, steps }: { step: number; steps: typeof RAIL_STEPS }) {
  return (
    <AuthRail
      trust
      legal={
        <>
          By continuing you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>. Cancel anytime from your billing settings.
        </>
      }
    >
      <div className="ob-steps">
        {steps.map((s, i) => {
          const state = i < step ? "done" : i === step ? "active" : "todo";
          return (
            <div key={i} className={"ob-step " + state}>
              <div className="ob-step-dot">{i < step ? <Check size={14} strokeWidth={3} /> : i + 1}</div>
              <div>
                <div className="ob-step-label">{s.label}</div>
                <div className="ob-step-desc">{s.desc}</div>
              </div>
            </div>
          );
        })}
      </div>
    </AuthRail>
  );
}

/* --------------------------------- page ----------------------------------- */

export default function OnboardingPage() {
  const revision = useAuthWebMcp(true);
  return (
    <Suspense
      fallback={
        <div className="ob-root" style={{ display: "grid", placeItems: "center", height: "100vh" }}>
          <Loader2 className="animate-spin" style={{ color: "#9ca3af" }} />
        </div>
      }
    >
      <OnboardingWizard key={revision} />
    </Suspense>
  );
}

function OnboardingWizard() {
  const domainLabel = useAgentDomainLabel();
  const [step, setStep] = useState<StepKey>("signup");
  const [ready, setReady] = useState(false);

  // signup
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [signupError, setSignupError] = useState("");
  const [signupLoading, setSignupLoading] = useState(false);
  const [humanCheck, setHumanCheck] = useState<HumanCheckChallenge | null>(null);
  const [linkSent, setLinkSent] = useState(false);
  const [linkError, setLinkError] = useState("");
  const socialProviders = useSocialProviders();
  // `?email=` and `?name=` fill the form: the `auth_sign_up` WebMCP tool puts them there, and the
  // person still types the password and presses Create account (docs/features/sign-up.md).
  const searchParams = useSearchParams();
  const prefillEmail = searchParams.get("email");
  const prefillName = searchParams.get("name");
  useEffect(() => {
    if (prefillEmail) setEmail(prefillEmail);
    if (prefillName) setName(prefillName);
  }, [prefillEmail, prefillName]);

  // agent
  const [agentName, setAgentName] = useState("");
  const [slug, setSlug] = useState("");
  // The suggested name (onboarding.suggestAgentName): asked once, on the first visit to the step
  // with no saved draft, and never put over anything the person typed or saved.
  const [suggesting, setSuggesting] = useState(false);
  const nameTouched = useRef(false);
  const suggestionAsked = useRef(false);
  const hasDraft = useRef(false);
  // The first template in the list is the one a new agent starts from.
  const [template, setTemplate] = useState<string>(TEMPLATES[0].id);
  const [note, setNote] = useState("");
  const [agentLoading, setAgentLoading] = useState(false);
  // Size and location. `placement` is the catalogue + live stock; `picked` is what this person chose,
  // which starts as the recommendation so the step is one click for anyone who ignores the section.
  const [placement, setPlacement] = useState<PlacementOptions | null>(null);
  const [picked, setPicked] = useState<PlacementValue | null>(null);
  // Whether Checkout would give this organization the free trial (Solo, a Small or Standard agent in
  // the EU). null until asked. When it would, the step opens on the trial's EU agent (`trialPlacement`:
  // Small, or Standard when Small is short) instead of the usual default.
  const [trialOffered, setTrialOffered] = useState<boolean | null>(null);

  // plan
  const billing = "monthly" as "monthly" | "annual";
  const [planId, setPlanId] = useState<string>("starter");
  const [planLoading, setPlanLoading] = useState(false);
  // False while ONBOARDING_SKIP_PAYMENT is on: the plan step creates the agent directly.
  const [paymentRequired, setPaymentRequired] = useState(true);
  const [planError, setPlanError] = useState("");
  // A promotion code (docs/features/billing.md, "Coupons"). It replaces the free trial.
  const [couponCode, setCouponCode] = useState("");
  const [couponOpen, setCouponOpen] = useState(false);
  // The cities the typed code covers, once Checkout refused it for the agent's city (the 3-month
  // offers cover the EU only). The placement step then offers only those. Cleared when the code changes.
  const [codeLocations, setCodeLocations] = useState<string[] | null>(null);
  const shownPlacement = placement && codeLocations ? billingRules.placementForCode(placement, codeLocations) : placement;
  // Live Stripe headline prices, keyed by plan name; null until loaded.
  const [livePrices, setLivePrices] = useState<Record<
    string,
    { monthlyBase: number | null; annualBase: number | null }
  > | null>(null);

  // The recovery key: the first agent's disk, and its firewall's, are sealed to it, so it has to
  // exist before either is built (docs/plans/disk-encryption.md §7.1). `keyNeed` is null until it has been asked (the person may not be signed in yet),
  // and the step is assumed to be there until the server says it is not: every new organization
  // with encrypted boxes needs one.
  const [keyNeed, setKeyNeed] = useState<RecoveryKeyRequirement | null>(null);
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);
  const [typedSaved, setTypedSaved] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  // Paid, but the agent was refused for want of a key: saving it restarts provisioning.
  const [resumeAfterKey, setResumeAfterKey] = useState(false);
  const recoveryStep = keyNeed?.state !== "not_needed";
  const { recoveryKey, failed: keyFailed } = useNewRecoveryKey(step === "recovery" && !savedFingerprint && keyNeed?.state !== "needed_via_backups");
  // A new key needs its own "I saved it": what was typed for a key that is gone must not carry over.
  useEffect(() => {
    setTypedSaved("");
  }, [recoveryKey]);

  const loadKeyNeed = async (): Promise<RecoveryKeyRequirement | null> => {
    try {
      const need = await orpc.backups.keyRequirement();
      setKeyNeed(need);
      if (need.state === "set") setSavedFingerprint(need.fingerprint ?? "saved");
      return need;
    } catch {
      return null;
    }
  };

  // Another organization this user could go back to instead of finishing this draft.
  const [otherOrganization, setOtherOrganization] = useState<{ id: string; name: string } | null>(null);

  const leaveOnboarding = async (event: React.MouseEvent) => {
    event.preventDefault();
    if (!otherOrganization) return;
    try {
      await orpc.organizations.setActive({ organizationId: otherOrganization.id });
      window.location.href = "/dashboard";
    } catch {
      window.location.href = "/dashboard";
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const state = await orpc.onboarding.getState();
        if (cancelled) return;
        // Reaching here without throwing means the user is already authenticated (getState is an
        // authedProcedure — it throws UNAUTHORIZED when signed out). A null draft is a legacy/seeded
        // org created before onboarding existed, which dashboard/layout.tsx also treats as done — so
        // send them to the console instead of stranding them on the "create account" step.
        if (!state) return void (window.location.href = "/dashboard");
        if (state.status === "completed") return void (window.location.href = "/dashboard");
        const need = await loadKeyNeed();
        if (cancelled) return;
        const mustSaveKey = need?.state === "needed" || need?.state === "needed_via_backups";
        if (state?.status === "paid") {
          // Paid before this step existed, and the agent was refused for want of a key — or the key
          // was saved and restarting provisioning failed. The server remembers which.
          const progress = state.vmId ? null : await orpc.onboarding.getProvisioningProgress().catch(() => null);
          if (cancelled) return;
          if (progress?.phase === "needs_recovery_key") {
            setResumeAfterKey(true);
            setStep("recovery");
          } else {
            return void (window.location.href = "/onboarding/provisioning");
          }
        }
        if (state?.agent) {
          hasDraft.current = true;
          setAgentName(state.agent.name);
          setSlug(state.agent.slug);
          // A draft saved before the template list changed may hold an id that is no longer offered.
          if (TEMPLATES.some((t) => t.id === state.agent?.template)) setTemplate(state.agent.template);
          setNote(state.agent.note ?? "");
          // The saved pick, so coming back keeps it rather than resetting to the default.
          if (state.agent.size && state.agent.location) setPicked({ size: state.agent.size, location: state.agent.location });
        }
        if (state?.plan) {
          const id = state.plan.name.toLowerCase();
          setPlanId(PLANS.some((p) => p.id === id) ? id : "starter");
        }
        if (state?.status === "paid") {
          /* handled above */
        } else if (state?.status === "plan_selected" || state?.status === "configured") setStep(mustSaveKey ? "recovery" : "plan");
        else if (state) setStep("agent");

        // Only the organization created at signup carries a draft, so anything else this user
        // belongs to is somewhere they can go instead of finishing this wizard.
        const organizations = await orpc.organizations.list().catch(() => []);
        const other = organizations.find((o) => !o.active);
        if (!cancelled && other) setOtherOrganization({ id: other.id, name: other.name });
      } catch {
        // unauthenticated → start at signup
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    orpc.onboarding
      .getPaymentMode()
      .then((mode) => {
        if (!cancelled) setPaymentRequired(mode.paymentRequired);
      })
      .catch(() => {
        /* assume payment is required */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // A Google or GitHub sign-up skipped the name field: start the agent from the account's name, as
  // the email sign-up does. The session is already loaded for the WebMCP tools, so this costs nothing.
  const { data: currentSession } = useSession();
  const accountName = currentSession?.user?.name?.trim() ?? "";
  useEffect(() => {
    if (step !== "agent" || agentName || !accountName || accountName.includes("@")) return;
    setAgentName(accountName);
    setSlug(autoSlug(accountName));
    // Only the first time the step opens empty; clearing the field afterwards must stick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, accountName]);

  // A better starting name than the person's own: a small model suggests a few from their name and
  // email, and the server returns the first free one. The prefill above shows meanwhile; the answer
  // replaces it only if the person has not typed in either field. Errors leave the prefill.
  useEffect(() => {
    if (step !== "agent" || suggestionAsked.current || hasDraft.current) return;
    suggestionAsked.current = true;
    setSuggesting(true);
    void orpc.onboarding
      .suggestAgentName()
      .then((s) => {
        if (!s || nameTouched.current) return;
        setAgentName(s.name);
        setSlug(s.slug);
      })
      .catch(() => {})
      .finally(() => setSuggesting(false));
  }, [step]);

  // Size and location, once the person is on the step that shows them. The org exists by then (the
  // signup step created it), so its zone — if it somehow already has a box — is known.
  useEffect(() => {
    if (step !== "agent" || placement) return;
    let cancelled = false;
    void orpc.agents
      .getPlacement()
      .then((opts) => {
        if (!cancelled) setPlacement(opts);
      })
      // Not fatal: with nothing picked the server provisions its own defaults, exactly as before.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [step, placement]);

  // The trial offer, on the two steps that show it. Signed in by then.
  useEffect(() => {
    if ((step !== "agent" && step !== "plan") || trialOffered !== null) return;
    let cancelled = false;
    void orpc.onboarding
      .getTrialOffer()
      .then((r) => {
        if (!cancelled) setTrialOffered(r.offered);
      })
      .catch(() => {
        if (!cancelled) setTrialOffered(false);
      });
    return () => {
      cancelled = true;
    };
  }, [step, trialOffered]);

  // The starting pick, once both are known: the free trial's EU agent when it is on offer and in
  // stock (Small, or Standard when Small is short), else the usual recommendation. A pick already made (or saved) is kept while the options
  // still offer it; a saved one they no longer offer is replaced.
  useEffect(() => {
    // On the step that shows the pick only: a code refused on the plan step must not move the agent
    // behind the person's back while the saved draft still says otherwise.
    if (step !== "agent" || !shownPlacement || trialOffered === null) return;
    const trial = trialOffered && !codeLocations ? trialPlacement(shownPlacement) : null;
    const offered = (p: PlacementValue) =>
      shownPlacement.sizes.some((s) => s.id === p.size) && shownPlacement.locations.some((l) => l.id === p.location && l.allowed);
    // A code's limit keeps the size picked and moves only the city.
    setPicked((p) => (p && offered(p) ? p : (trial ?? { size: p && codeLocations ? p.size : shownPlacement.defaults.size, location: shownPlacement.defaults.location })));
    // shownPlacement is derived from these two.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, placement, codeLocations, trialOffered]);

  // Load live Stripe prices once the user reaches the (authenticated) plan step.
  useEffect(() => {
    if (step !== "plan" || livePrices) return;
    let cancelled = false;
    orpc.onboarding
      .getPlans()
      .then((rows) => {
        if (cancelled) return;
        setLivePrices(
          Object.fromEntries(
            rows.map((r) => [
              r.name,
              { monthlyBase: r.monthlyBase, annualBase: r.annualBase },
            ]),
          ),
        );
      })
      .catch(() => {
        /* keep the static fallback numbers */
      });
    return () => {
      cancelled = true;
    };
  }, [step, livePrices]);

  // The funnel's page views (docs/features/signup-funnel.md): the sign-up form once it is shown, each
  // later step as it opens, and a return from Checkout's Back link (`?step=plan`, its cancel URL).
  const cancelledCheckout = searchParams.get("step") === "plan";
  useEffect(() => {
    if (!ready) return;
    if (step === "signup") reportSignupView({ page: "register" });
    else {
      reportSignupView({ page: "onboarding_step", step });
      if (step === "plan" && cancelledCheckout) reportSignupView({ page: "checkout_return", result: "cancel" });
    }
  }, [ready, step, cancelledCheckout]);

  const signupValid = !!name.trim() && /\S+@\S+\.\S+/.test(email) && password.length >= 8;

  async function handleSignup(turnstileToken?: string) {
    if (!signupValid) return;
    setSignupError("");
    setSignupLoading(true);
    try {
      const { error } = await signUp.email(
        { email: email.trim(), password, name: name.trim() },
        turnstileToken ? { headers: { [TURNSTILE_TOKEN_HEADER]: turnstileToken } } : undefined,
      );
      // The sign-up check flagged this browser: show "Confirm you're human" (docs/features/sign-up.md).
      const challenge = humanCheckChallenge(error);
      if (challenge) {
        setHumanCheck(challenge);
        if (turnstileToken) setSignupError(challenge.message);
        return;
      }
      if (error) return setSignupError(error.message || "Couldn’t create the account");
      const { error: signinError } = await signIn.email({ email: email.trim(), password });
      if (signinError) return setSignupError(signinError.message || "Account created, but sign-in failed. Try signing in.");
      if (!agentName) {
        setAgentName(name.trim());
        setSlug(autoSlug(name));
      }
      void loadKeyNeed();
      setStep("agent");
    } catch (e) {
      setSignupError(e instanceof Error ? e.message : "Couldn’t create your account. Try again.");
    } finally {
      setSignupLoading(false);
    }
  }

  function samlNotice() {
    setSignupError("SAML SSO is coming soon. Use another way to sign up for now.");
  }

  async function handleAgent() {
    if (!agentName.trim() || !slug) return;
    // What is saved is what the person saw: a suggestion arriving now must not change it.
    nameTouched.current = true;
    setAgentLoading(true);
    try {
      // The template comes from the typed TEMPLATES const; the schema re-validates. Channels are
      // set up from the console after the agent exists (docs/features/channels.md).
      await orpc.onboarding.saveAgentConfig({
        name: agentName.trim(),
        slug,
        template: template as OnboardingTemplate,
        // An empty note is no note.
        note: note.trim() || undefined,
        timeZone: (() => {
          try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
          } catch {
            return undefined;
          }
        })(),
        channels: [],
        // Omitted when the options never loaded, which means "whatever the server would choose".
        size: picked?.size as OnboardingSize,
        location: picked?.location as OnboardingLocation,
      });
      const need = keyNeed ?? (await loadKeyNeed());
      setStep(need?.state === "not_needed" ? "plan" : "recovery");
    } finally {
      setAgentLoading(false);
    }
  }

  /**
   * Save the recovery key's two PUBLIC halves. The secret half stays in this page (`recoveryKey`)
   * and is gone as soon as the step is left.
   */
  async function handleRecoveryKey() {
    setKeyError(null);
    if (!savedFingerprint) {
      if (!recoveryKey) return;
      setKeyBusy(true);
      try {
        const { fingerprint } = await orpc.backups.setFirstKey({
          recoveryPublicKey: recoveryKey.publicKey,
          recoverySigningPublicKey: recoveryKey.signingPublicKey,
        });
        setSavedFingerprint(fingerprint);
        setKeyNeed({ state: "set", fingerprint });
      } catch (e) {
        // Another tab may have saved a key a moment ago. Then the key on THIS screen was not used,
        // and saying nothing would leave the person keeping a key that opens nothing: stop, show the
        // fingerprint of the one that was saved, and let them continue only from that state.
        const need = await loadKeyNeed();
        setKeyError(
          need?.state === "set"
            ? `A recovery key was already saved for your organization, probably from another tab (fingerprint ${need.fingerprint ?? "unknown"}). The key shown here was not used. Make sure the one you kept has that fingerprint.`
            : e instanceof Error
              ? e.message
              : "Couldn’t save your recovery key",
        );
        setKeyBusy(false);
        return;
      }
      setKeyBusy(false);
    }
    if (resumeAfterKey) {
      setKeyBusy(true);
      try {
        await orpc.onboarding.resumeProvisioning();
        window.location.href = "/onboarding/provisioning";
      } catch (e) {
        setKeyError(e instanceof Error ? e.message : "Couldn’t create your agent");
        setKeyBusy(false);
      }
      return;
    }
    setStep("plan");
  }

  async function handlePlan() {
    const plan = planById(planId);
    if (plan.custom || !plan.planName) {
      window.location.href = "mailto:sales@controlclaw.com?subject=Enterprise%20plan%20enquiry";
      return;
    }
    setPlanError("");
    setPlanLoading(true);
    try {
      await orpc.onboarding.savePlanSelection({ name: plan.planName, interval: "monthly" });
      const { url, error, codeLocations: covered } = await createOnboardingCheckout(couponCode.trim() || undefined);
      if (covered) setCodeLocations(covered);
      if (!url) throw new Error(error || "Couldn’t start checkout");
      window.location.href = url;
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : "Couldn’t start checkout");
      setPlanLoading(false);
    }
  }


  if (!ready) {
    return (
      <div className="ob-root" style={{ display: "grid", placeItems: "center", height: "100vh" }}>
        <Loader2 className="animate-spin" style={{ color: "#9ca3af" }} />
      </div>
    );
  }

  // Base (headline) price, preferring live Stripe prices, falling back to static.
  const basePrice = (p: OnbPlan) => {
    const live = p.planName ? livePrices?.[p.planName] : undefined;
    return billing === "annual" ? live?.annualBase ?? p.baseAnnual : live?.monthlyBase ?? p.baseMonthly;
  };

  // Solo starts with the free trial when it is on offer and the drafted agent fits it. No pick at all
  // means the server's choice, which is the trial's Small EU agent when the trial applies.
  const soloTrial = !!trialOffered && (picked ? placementFitsTrial(picked) : true) && !couponCode.trim();

  // Solo's card prices the drafted agent the way Checkout bills it (`billingRules.draftedMonthlyCents`, the same
  // catalogue lines): $19 with a Small EU agent, $24 with a Standard one, the server's price otherwise.
  // No pick means what Checkout would pick: Small when the trial applies, else Standard.
  const draftSize = picked && isBoxSizeId(picked.size) ? picked.size : trialOffered ? "small" : undefined;
  const draftLocation = picked && isHetznerLocation(picked.location) ? picked.location : undefined;
  const soloPrice = billingRules.formatUsd(billingRules.draftedMonthlyCents("starter", draftSize, draftLocation));
  const draftPlace = locationInfo(draftLocation ?? DEFAULT_LOCATION);
  const soloDesc = `One person, one ${boxSize(draftSize ?? "standard")?.label ?? ""} agent${draftPlace?.region === "eu" ? ", EU servers" : ` in ${draftPlace?.city}`}.`;

  // The free trial is what this step starts: Solo picked while the trial is on offer. Nothing is paid now.
  const trialPicked = paymentRequired && planId === "starter" && soloTrial;
  const steps = stepsFor({ paymentRequired, recoveryStep, trial: trialPicked });
  const total = steps.length;
  const stepNo = (key: StepKey) => Math.max(1, steps.findIndex((s) => s.key === key) + 1);

  return (
    <div className="ob-root ob-shell">
      <Rail step={stepNo(step) - 1} steps={steps} />
      <div className="ob-main">
        <AuthTopBar>
          {step === "signup" ? (
            <span>
              Already have an account? <a href="/login">Sign in</a>
            </span>
          ) : otherOrganization ? (
            // A user can belong to several organizations, and only the one created at signup has
            // an unfinished draft. Without this, switching into it from the console strands them
            // here: the org switcher lives in the console they were just redirected away from.
            <span>
              <a href="#" data-testid="onboarding-leave" onClick={leaveOnboarding}>
                Back to {otherOrganization.name}
              </a>
            </span>
          ) : (
            <span>
              Need help? <a href="#">Talk to us</a>
            </span>
          )}
        </AuthTopBar>

        {/* -------- Step 1: signup -------- */}
        {step === "signup" && (
          <div className="ob-content mid">
            <Head step={stepNo("signup")} total={total} title={<>Create your <span className="serif">ControlClaw</span> account</>} sub="Get a managed OpenClaw agent behind its own firewall in a few minutes." />
            <div className="ob-form">
              <SocialSignInError />
              <SocialSignInButtons callbackURL="/onboarding" newUserCallbackURL="/onboarding" errorCallbackURL="/onboarding" />
              <button type="button" className="ob-sso full" onClick={samlNotice}>
                <Key size={15} /> Continue with SAML SSO
              </button>

              <div className="ob-divider">{socialProviders.length > 0 ? "or sign up with email" : "or with email"}</div>

              <div className="form-grid-2">
                <div className="field">
                  <label className="label">Full name</label>
                  <input className="input" placeholder="Jamie Rivera" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
                </div>
                <div className="field">
                  <label className="label">Work email</label>
                  <input className="input" type="email" placeholder="jamie@acme.com" value={email} onChange={(e) => setEmail(e.target.value)} />
                </div>
              </div>

              <div className="field">
                <label className="label">Password</label>
                <div className="ob-input-affix">
                  <input className="input" type={showPw ? "text" : "password"} placeholder="At least 8 characters" value={password} onChange={(e) => setPassword(e.target.value)} style={{ paddingRight: 42 }} />
                  <button className="affix-btn" onClick={() => setShowPw((s) => !s)} aria-label={showPw ? "Hide password" : "Show password"}>
                    {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                <span className="field-hint">At least 8 characters. A mix of letters, numbers and symbols is stronger.</span>
              </div>

              {humanCheck ? (
                <HumanCheckPanel
                  challenge={humanCheck}
                  busy={signupLoading}
                  onToken={(token) => void handleSignup(token)}
                  emailFallback={{
                    email: email.trim(),
                    sent: linkSent,
                    error: linkError,
                    send: async () => {
                      setLinkError("");
                      const result = await orpc.signupRequests.sendToSelf({ email: email.trim(), name: name.trim() });
                      if (result.ok) setLinkSent(true);
                      else setLinkError(result.message);
                    },
                  }}
                />
              ) : null}
              {signupError && <p className="ob-error">{signupError}</p>}
            </div>
            {humanCheck ? null : (
              <Nav onNext={() => void handleSignup()} nextLabel="Create account" canNext={signupValid} loading={signupLoading} />
            )}
          </div>
        )}

        {/* -------- Step 2: configure agent -------- */}
        {step === "agent" && (
          <div className="ob-content mid">
            <Head step={stepNo("agent")} total={total} title={<>Configure your first <span className="serif">agent</span></>} sub="ControlClaw creates, hosts and secures a new OpenClaw agent behind your firewall. You can change any of this later." />
            <div className="ob-form">
              <div className="form-grid-2">
                <div className="field">
                  <label className="label">Agent name</label>
                  <input className="input" placeholder="Acme Support Bot" value={agentName} autoFocus onChange={(e) => { nameTouched.current = true; setAgentName(e.target.value); setSlug(autoSlug(e.target.value)); }} />
                  {suggesting && (
                    <span className="field-hint" data-testid="agent-name-suggesting" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Loader2 size={12} className="animate-spin" aria-hidden />
                      Finding a free name…
                    </span>
                  )}
                </div>
                <div className="field">
                  <label className="label">Subdomain</label>
                  <div className="input-with-prefix">
                    <input placeholder="support" value={slug} onChange={(e) => { nameTouched.current = true; setSlug(autoSlug(e.target.value)); }} />
                    <span className="prefix">{domainLabel}</span>
                  </div>
                </div>
              </div>

              <div className="field">
                <label className="label">Start from a template</label>
                <div className="choice-grid">
                  {TEMPLATES.map((t) => (
                    <button type="button" key={t.id} className={"choice" + (template === t.id ? " sel" : "")} onClick={() => setTemplate(t.id)}>
                      <span className="c-ico"><t.Icon size={16} /></span>
                      <span>
                        <span className="c-name">{t.name}</span>
                        <span className="c-sub">{t.sub}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="field">
                <label className="label" htmlFor="onboarding-note">
                  Note <span style={{ fontWeight: 400, color: "var(--muted-foreground)" }}>(optional)</span>
                </label>
                <input
                  id="onboarding-note"
                  className="input"
                  placeholder="for Anna, sales"
                  value={note}
                  maxLength={200}
                  autoComplete="off"
                  data-testid="onboarding-note"
                  // One line: a pasted line break becomes a space.
                  onChange={(e) => setNote(e.target.value.replace(/[\r\n]+/g, " "))}
                />
                <span className="field-hint">One line about this agent. The template can use it, for example in the agent’s instructions.</span>
              </div>

              <div className="field">
                <PlacementPicker
                  // Shown as loading until the trial offer is known too, so it does not open on one
                  // default and jump to another.
                  options={trialOffered === null ? null : shownPlacement}
                  value={picked ?? { size: "standard", location: "nbg1" }}
                  onChange={setPicked}
                  idPrefix="onboarding"
                  // A code replaces the trial, so its card goes once the code is known to apply here.
                  onboarding={{ trialOffered: !!trialOffered && !codeLocations }}
                  // Back from a refused code: open, so the cities it covers are in view.
                  defaultOpen={!!codeLocations}
                />
              </div>

              <div className="banner">
                <span className="b-ico"><ShieldCheck size={16} /></span>
                <div>
                  The AI firewall and your security rules apply from the first request. Your agent starts with web chat. Connect Telegram, WhatsApp or Slack from the console once it is live.
                </div>
              </div>
            </div>
            <Nav onBack={() => setStep("signup")} onNext={handleAgent} canNext={!!agentName.trim() && !!slug} loading={agentLoading} />
          </div>
        )}

        {/* -------- Step 3: the recovery key, before anything is built -------- */}
        {step === "recovery" && (
          <OnboardingRecoveryKeyStep
            step={stepNo("recovery")}
            total={total}
            recoveryKey={recoveryKey}
            failed={keyFailed}
            typed={typedSaved}
            onTypedChange={setTypedSaved}
            savedFingerprint={savedFingerprint}
            viaBackups={keyNeed?.state === "needed_via_backups"}
            busy={keyBusy}
            error={keyError}
            onBack={resumeAfterKey ? undefined : () => setStep("agent")}
            onContinue={() => void handleRecoveryKey()}
            continueLabel={resumeAfterKey ? "Create my agent" : "Continue"}
          />
        )}

        {/* -------- Step 4: choose plan -------- */}
        {step === "plan" && (
          <div className="ob-content wide">
            <Head
              step={stepNo("plan")}
              total={total}
              center
              title="Choose a plan"
              sub={
                trialPicked
                  ? "Every plan includes the AI firewall, auto-updates and a Chrome session. Solo starts with 14 days free. Stripe asks for a card and charges nothing now."
                  : paymentRequired
                  ? "Every plan includes the AI firewall, auto-updates and a Chrome session. ControlClaw creates your agent right after payment."
                  : "Every plan includes the AI firewall, auto-updates and a Chrome session. No payment is needed during the test period: ControlClaw creates your agent right away."
              }
            />

            <div className="ob-plans">
              {PLANS.map((p) => {
                const sel = planId === p.id;
                return (
                  <button type="button" key={p.id} className={"ob-plan" + (sel ? " sel" : "") + (p.custom ? " enterprise" : "")} onClick={() => setPlanId(p.id)}>
                    {p.popular && <span className="ob-plan-ribbon">Most popular</span>}
                    {p.id === "starter" && soloTrial && (
                      <span className="ob-plan-ribbon trial" data-testid="plan-trial-ribbon">
                        14-day free trial
                      </span>
                    )}
                    <div className="ob-plan-top">
                      <span className="ob-plan-name">{p.name}</span>
                      <span className="ob-plan-radio"><Check size={13} strokeWidth={3} /></span>
                    </div>
                    {p.custom ? (
                      <div className="ob-plan-amt"><span className="n">Custom</span></div>
                    ) : (
                      <div className="ob-plan-amt">
                        <span className="n" data-testid={`plan-price-${p.id}`}>
                          {p.id === "starter" ? soloPrice : `$${basePrice(p)}`}
                        </span>
                        <span className="per">/mo</span>
                      </div>
                    )}
                    <p className="ob-plan-desc">{p.id === "starter" ? soloDesc : p.desc}</p>
                    <ul className="ob-plan-feats">
                      {/* A code replaces the trial, so its line goes while one is typed. */}
                      {(p.id === "starter" && couponCode.trim() ? p.feats.slice(1) : p.feats).map((f, i) => (
                        <li key={i}><Check size={14} strokeWidth={2.5} /> {f}</li>
                      ))}
                    </ul>
                  </button>
                );
              })}
            </div>

            {paymentRequired && !planById(planId).custom && (
              <div style={{ maxWidth: 360, margin: "18px auto 0", textAlign: "center" }} data-testid="plan-coupon">
                {couponOpen ? (
                  <div className="field">
                    <label className="label" htmlFor="plan-coupon-code">Code</label>
                    <input
                      id="plan-coupon-code"
                      className="input"
                      placeholder="Your code"
                      value={couponCode}
                      autoFocus
                      maxLength={40}
                      style={{ fontFamily: "var(--font-mono, monospace)", textTransform: "uppercase" }}
                      onChange={(e) => {
                        setCouponCode(e.target.value);
                        setCodeLocations(null);
                      }}
                      data-testid="plan-coupon-input"
                    />
                    <p style={{ fontSize: 12.5, color: "var(--ink-2)", marginTop: 6 }}>A code replaces the 14-day trial. Your card is still asked for and is charged when the free months end.</p>
                  </div>
                ) : (
                  <button type="button" className="ob-link" style={{ fontSize: 13, color: "var(--ink-2)", textDecoration: "underline", background: "none", border: 0, cursor: "pointer" }} onClick={() => setCouponOpen(true)} data-testid="plan-coupon-open">
                    Have a code?
                  </button>
                )}
              </div>
            )}
            {planError && (
              <p style={{ color: "var(--allow-fg)", fontSize: 13, textAlign: "center", marginTop: 14 }} data-testid="plan-error">
                {planError}
                {codeLocations ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="ob-link"
                      style={{ fontSize: 13, color: "inherit", textDecoration: "underline", background: "none", border: 0, padding: 0, cursor: "pointer" }}
                      onClick={() => {
                        setPlanError("");
                        setStep("agent");
                      }}
                      data-testid="plan-code-change-datacenter"
                    >
                      Change the datacenter
                    </button>
                  </>
                ) : null}
              </p>
            )}
            <Nav onBack={() => setStep(recoveryStep ? "recovery" : "agent")} onNext={handlePlan} loading={planLoading} nextLabel={planById(planId).custom ? "Contact sales" : trialPicked ? "Proceed" : paymentRequired ? "Continue to payment" : "Create my agent"} />
          </div>
        )}
      </div>
    </div>
  );
}
