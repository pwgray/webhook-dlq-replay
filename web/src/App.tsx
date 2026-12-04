import React, { useState } from "react";
import { createDlqClient } from "./dlqClient";
import { DlqConsolePage } from "./DlqConsolePage";

/** Empty means "same origin": the API serves this UI, or Vite proxies to it in development. */
const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? "";

// sessionStorage, not localStorage: the key is forgotten when the tab closes.
const STORAGE_KEY = "dlq-console.apiKey";

function readStoredKey(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export const App: React.FC = () => {
  const [apiKey, setApiKey] = useState<string | null>(readStoredKey);

  const signOut = () => {
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* storage unavailable: nothing to clear */
    }
    setApiKey(null);
  };

  if (!apiKey) {
    return (
      <SignIn
        onSignedIn={(key) => {
          try {
            sessionStorage.setItem(STORAGE_KEY, key);
          } catch {
            /* storage unavailable: stay signed in for this page only */
          }
          setApiKey(key);
        }}
      />
    );
  }

  return (
    <div className="app">
      <header className="app-header">
        <h1>Webhook DLQ Console</h1>
        <button type="button" onClick={signOut}>
          Sign out
        </button>
      </header>
      <DlqConsolePage apiBaseUrl={API_BASE_URL} apiKey={apiKey} />
    </div>
  );
};

const SignIn: React.FC<{ onSignedIn: (apiKey: string) => void }> = ({ onSignedIn }) => {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = value.trim();
    if (!key) return;
    setChecking(true);
    setError(null);
    try {
      // Check the key with a real request before showing the console.
      await createDlqClient(API_BASE_URL, key).listDlq({ limit: 1 });
      onSignedIn(key);
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      setError(
        message.includes("(401)")
          ? "That API key wasn't accepted. Check it and try again."
          : "Couldn't reach the API. Is the server running?"
      );
    } finally {
      setChecking(false);
    }
  };

  return (
    <main className="sign-in">
      <form className="sign-in-card" onSubmit={submit}>
        <h1>Webhook DLQ Console</h1>
        <label htmlFor="api-key">Workspace API key</label>
        <input
          id="api-key"
          type="password"
          autoComplete="off"
          placeholder="wh_live_..."
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        {error && (
          <div role="alert" className="dlq-error">
            {error}
          </div>
        )}
        <button type="submit" disabled={checking || !value.trim()}>
          {checking ? "Checking..." : "Sign in"}
        </button>
        <p className="hint">
          Create one with <code>npm run create-workspace</code> or <code>POST /v1/api-keys</code>.
        </p>
      </form>
    </main>
  );
};
