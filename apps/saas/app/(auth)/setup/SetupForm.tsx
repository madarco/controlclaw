"use client";

import { useEffect, useState } from "react";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { signIn } from "@/lib/auth.client";
import { AuthHead, AuthShell } from "../components/AuthShell";
import { submitSetup } from "../lib/setup.actions";
import "../components/auth-shell.css";

/**
 * The setup page's form: the token from the log, the first account and the organization. After it
 * the person is signed in with the password they chose and lands on the console, or on the first
 * agent when the console runs in its container (`prepareThisMachine`).
 */
export function SetupForm({ emailSetUp }: { emailSetUp: boolean }) {
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [organizationName, setOrganizationName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // `/setup#token=…` fills the token, so a link printed by a script can carry it. A fragment never
  // reaches the server or its logs.
  useEffect(() => {
    const match = /(?:^|[#&])token=([^&]+)/.exec(window.location.hash);
    if (match) setToken(decodeURIComponent(match[1]));
  }, []);

  const valid = !!token.trim() && !!name.trim() && /\S+@\S+\.\S+/.test(email) && password.length >= 8 && organizationName.trim().length >= 2;

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await submitSetup({ token, name, email, password, organizationName });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const { error: signInError } = await signIn.email({ email: email.trim(), password });
      if (signInError) {
        window.location.href = "/login";
        return;
      }
      window.location.href = result.next;
    } catch {
      setError("Couldn’t finish the setup. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell testId="setup-page" width="mid">
      <AuthHead
        eyebrow="First run"
        title={
          <>
            Set up <span className="serif">ControlClaw</span>
          </>
        }
        sub="Create the first account and your organization. You become its owner, and you invite everyone else from the console."
      />
      <form
        className="ob-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="field">
          <label className="label" htmlFor="setup-token">
            Setup token
          </label>
          <input
            id="setup-token"
            className="input"
            autoComplete="off"
            spellCheck={false}
            placeholder="From the console's log"
            data-testid="setup-token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <span className="field-hint">
            The console prints it when it starts, in a line that begins with <code>[setup]</code>. Only the newest one works.
          </span>
        </div>

        <div className="form-grid-2">
          <div className="field">
            <label className="label" htmlFor="setup-name">
              Your name
            </label>
            <input id="setup-name" className="input" autoComplete="name" placeholder="Jamie Rivera" data-testid="setup-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label className="label" htmlFor="setup-email">
              Email
            </label>
            <input id="setup-email" className="input" type="email" autoComplete="email" placeholder="jamie@acme.com" data-testid="setup-email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
        </div>

        <div className="field">
          <label className="label" htmlFor="setup-password">
            Password
          </label>
          <div className="ob-input-affix">
            <input
              id="setup-password"
              className="input"
              type={showPassword ? "text" : "password"}
              autoComplete="new-password"
              placeholder="At least 8 characters"
              data-testid="setup-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              style={{ paddingRight: 42 }}
            />
            <button type="button" className="affix-btn" onClick={() => setShowPassword((s) => !s)} aria-label={showPassword ? "Hide password" : "Show password"}>
              {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          <span className="field-hint">
            {emailSetUp ? "At least 8 characters." : "At least 8 characters. This console has no email set up, so the password is how you sign in."}
          </span>
        </div>

        <div className="field">
          <label className="label" htmlFor="setup-org">
            Organization name
          </label>
          <input id="setup-org" className="input" autoComplete="organization" placeholder="Acme Inc" data-testid="setup-org" value={organizationName} onChange={(e) => setOrganizationName(e.target.value)} />
        </div>

        {error ? (
          <p className="ob-error" data-testid="setup-error">
            {error}
          </p>
        ) : null}

        <button type="submit" className="btn btn-primary btn-block" disabled={!valid || busy} data-testid="setup-submit">
          {busy ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
          {busy ? "Setting up…" : "Create account and organization"}
        </button>
      </form>
    </AuthShell>
  );
}
