import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { getErrorMessage } from "../api/types";
import {
  listSessions,
  revokeAllSessions,
  revokeSession,
  userApi,
  type AuthSessionDto,
} from "../api/endpoints";

const messageFrom = (err: unknown, fallback: string) => {
  const message = getErrorMessage(err);
  return message === "An unexpected error occurred" ? fallback : message;
};

type TwoFactorStatus = "loading" | "enabled" | "disabled" | "unavailable";

const TWO_FACTOR_DISPLAY: Record<
  TwoFactorStatus,
  { label: string; className: string }
> = {
  loading: {
    label: "Loading…",
    className: "text-slate-500 dark:text-slate-400",
  },
  enabled: {
    label: "Enabled",
    className: "text-green-700 dark:text-green-400",
  },
  disabled: {
    label: "Disabled",
    className: "text-amber-700 dark:text-amber-400",
  },
  unavailable: {
    label: "Unavailable",
    className: "text-red-600 dark:text-red-400",
  },
};

/**
 * Account security panel (#1184): active sessions + sign out everywhere + 2FA status.
 * Embed under the profile page as a "Security" tab.
 */
export default function AccountSecurity() {
  const [sessions, setSessions] = useState<AuthSessionDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [twoFactorStatus, setTwoFactorStatus] =
    useState<TwoFactorStatus>("loading");
  const navigate = useNavigate();
  const { clearAuth } = useAuth();

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setSessions(await listSessions());
    } catch (err) {
      setError(messageFrom(err, "Failed to load sessions"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Standard fetch-on-mount: `reload` sets `loading`/`error` synchronously
    // before its first await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);

  useEffect(() => {
    let cancelled = false;
    // The cached session user comes from login/refresh, which does not include
    // the 2FA flag, so the profile is requested here.
    userApi
      .getProfile()
      .then(({ twoFactorEnabled }) => {
        if (cancelled) return;
        if (typeof twoFactorEnabled !== "boolean") {
          setTwoFactorStatus("unavailable");
          return;
        }
        setTwoFactorStatus(twoFactorEnabled ? "enabled" : "disabled");
      })
      .catch(() => {
        if (!cancelled) setTwoFactorStatus("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onRevoke = async (id: string) => {
    setBusyId(id);
    try {
      await revokeSession(id);
      await reload();
    } catch (err) {
      setError(messageFrom(err, "Failed to revoke session"));
    } finally {
      setBusyId(null);
    }
  };

  const onRevokeAll = async () => {
    if (
      !window.confirm(
        "Sign out of every device? You will need to log in again.",
      )
    ) {
      return;
    }
    setBusyId("all");
    try {
      await revokeAllSessions();
      // This device's session was revoked too, so tear down auth state the
      // same way logout does (drops the in-memory token and the query cache)
      // and route to login inside the SPA rather than with a hard reload (#1325).
      clearAuth();
      navigate("/login", { replace: true });
    } catch (err) {
      setError(
        messageFrom(err, "Failed to sign out everywhere"),
      );
      setBusyId(null);
    }
  };

  return (
    <section className="rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 p-6 shadow-sm transition-colors duration-250">
      <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
        Security
      </h2>
      <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
        Manage active sessions and two-factor authentication.
      </p>

      <div className="mt-6 rounded-md bg-slate-50 dark:bg-white/5 p-4">
        <h3 className="text-sm font-medium text-slate-800 dark:text-slate-200">
          Two-factor authentication
        </h3>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Status:{" "}
          <span className={TWO_FACTOR_DISPLAY[twoFactorStatus].className}>
            {TWO_FACTOR_DISPLAY[twoFactorStatus].label}
          </span>
        </p>
      </div>

      <div className="mt-6">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-medium text-slate-800 dark:text-slate-200">
            Active sessions
          </h3>
          <button
            type="button"
            onClick={() => void onRevokeAll()}
            disabled={busyId === "all" || loading}
            className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            Sign out everywhere
          </button>
        </div>

        {error ? (
          <p
            role="alert"
            className="mt-3 text-sm text-red-600 dark:text-red-400"
          >
            {error}
          </p>
        ) : null}

        {loading ? (
          <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
            Loading sessions…
          </p>
        ) : sessions.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
            No active sessions.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-slate-100 dark:divide-white/10 rounded-md border border-slate-200 dark:border-white/10">
            {sessions.map((s) => (
              <li
                key={s.id}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    {s.device || s.userAgent || "Unknown device"}
                    {s.current ? (
                      <span className="ml-2 rounded bg-blue-100 dark:bg-blue-900/50 px-1.5 py-0.5 text-xs text-blue-800 dark:text-blue-300">
                        This device
                      </span>
                    ) : null}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    IP {s.ipAddress || "—"} · Last used{" "}
                    {new Date(s.lastUsedAt).toLocaleString()}
                  </p>
                </div>
                {!s.current ? (
                  <button
                    type="button"
                    onClick={() => void onRevoke(s.id)}
                    disabled={busyId === s.id}
                    className="rounded-md border border-slate-300 dark:border-white/10 px-3 py-1 text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-white/5 disabled:opacity-50"
                  >
                    Revoke
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
