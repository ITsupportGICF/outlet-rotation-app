"use client";

import { useActionState } from "react";

import {
  completeAccountSetupAction,
  type SetupState,
} from "@/lib/actions/admin-users";

const initialState: SetupState = { error: null };

export default function AccountSetupForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(
    completeAccountSetupAction,
    initialState,
  );

  return (
    <form action={formAction} className="space-y-5">
      <input type="hidden" name="token" value={token} />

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
          Password (at least 10 characters)
        </label>
        <input
          id="password"
          name="password"
          type="password"
          required
          autoComplete="new-password"
          className="field-input"
        />
      </div>

      <div>
        <label htmlFor="confirm" className="field-label">
          Confirm password
        </label>
        <input
          id="confirm"
          name="confirm"
          type="password"
          required
          autoComplete="new-password"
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
        {pending ? "Setting up…" : "Create my account"}
      </button>
      <p className="text-xs" style={{ color: "rgba(226,235,245,0.72)" }}>
        Your username is stored with your account. Your password is stored only as a one-way
        hash that nobody can read. See the{" "}
        <a href="/privacy" className="legal-link">Privacy Notice</a>.
      </p>
    </form>
  );
}
