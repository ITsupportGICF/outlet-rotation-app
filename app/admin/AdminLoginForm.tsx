"use client";

import { useActionState } from "react";

import { adminLoginAction, type AdminLoginState } from "@/lib/actions/admin";

const initialState: AdminLoginState = { error: null };

export default function AdminLoginForm() {
  const [state, formAction, pending] = useActionState(
    adminLoginAction,
    initialState,
  );

  return (
    <form action={formAction} className="mx-auto max-w-sm space-y-5">
      <div>
        <label htmlFor="username" className="field-label">
          Username
        </label>
        <input
          id="username"
          name="username"
          type="text"
          required
          autoComplete="username"
          className="field-input"
        />
      </div>

      <div>
        <label htmlFor="password" className="field-label">
          Password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          required
          autoComplete="current-password"
          className="field-input"
        />
      </div>

      {state.error && (
        <div
          role="alert"
          className="rounded-xl px-4 py-3 text-sm"
          style={{ background: "var(--tone-danger-bg)", border: "1px solid var(--tone-danger-border)", color: "var(--tone-danger-text)" }}
        >
          {state.error}
        </div>
      )}

      <button
        type="submit"
        disabled={pending}
        className="btn btn-primary btn-lg btn-block"
      >
        {pending ? "Checking…" : "Unlock Admin Center"}
      </button>
      <p className="text-xs" style={{ color: "rgba(226,235,245,0.72)" }}>
        Sign-in attempts, including failed ones, are recorded for security, and accounts lock
        after repeated failures. See the{" "}
        <a href="/privacy" className="legal-link">Privacy Notice</a>.
      </p>
    </form>
  );
}
