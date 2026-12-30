import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { User } from "@supabase/supabase-js";
import { getAuthRedirectUrl, getSupabase, isSupabaseConfigured } from "../lib/supabase";
import { isStagingMode } from "../env/getSpeechTokenUrl";
import { listLocalResults, saveLocalResult } from "../stats/localResults";
import { fetchProfile, fetchResults, pushLocalResults, saveResult, setSubscriptionStub } from "../stats/api";
import type { GameResult, Profile } from "../stats/types";
import { AccountContext, type AccountValue, type NewGameResult } from "./context";

function nextAttempt(results: GameResult[], gameNo: number): number {
  const played = results.filter((r) => r.gameNo === gameNo);
  return played.length === 0 ? 1 : Math.max(...played.map((r) => r.attempt)) + 1;
}

/**
 * Cloud rows plus anything still waiting on the device, newest first. A game
 * whose upload failed has to appear in the stats straight away — otherwise the
 * player watches it vanish and has no reason to trust the account at all.
 */
function mergeResults(cloud: GameResult[], pending: GameResult[]): GameResult[] {
  const seen = new Set(cloud.map((r) => `${r.gameNo}:${r.attempt}`));
  const extras = pending.filter((r) => !seen.has(`${r.gameNo}:${r.attempt}`));
  if (extras.length === 0) return cloud;
  return [...cloud, ...extras].sort((a, b) => b.gameNo - a.gameNo || b.attempt - a.attempt);
}

export default function AccountProvider({ children }: { children: ReactNode }) {
  const supabase = useMemo(() => getSupabase(), []);
  const accountsEnabled = isSupabaseConfigured();

  const [user, setUser] = useState<User | null>(null);
  // Cloud state is only meaningful while signed in; the device list is what
  // everyone else sees. Both are kept apart so signing out needs no cleanup
  // pass over state that React can derive.
  const [cloudProfile, setCloudProfile] = useState<Profile | null>(null);
  const [cloudResults, setCloudResults] = useState<GameResult[]>([]);
  const [deviceResults, setDeviceResults] = useState<GameResult[]>(() => listLocalResults());
  const [loading, setLoading] = useState<boolean>(accountsEnabled);
  const [resultsLoading, setResultsLoading] = useState<boolean>(false);
  const [justMigrated, setJustMigrated] = useState<number>(0);
  // Set when the player signs out, so the empty profile can explain itself
  // instead of looking like the account lost everything.
  const [justSignedOut, setJustSignedOut] = useState<boolean>(false);

  // Session: restore on load, then follow sign-in / sign-out / token refresh.
  useEffect(() => {
    if (!supabase) return;
    let cancelled = false;

    supabase.auth.getSession().then(({ data }) => {
      if (cancelled) return;
      setUser(data.session?.user ?? null);
      setLoading(false);
    });

    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
      setLoading(false);
    });

    return () => {
      cancelled = true;
      data.subscription.unsubscribe();
    };
  }, [supabase]);

  // Signing in moves this device's games into the account, then we read the
  // account back. Signed out, `results` falls back to the device list below.
  useEffect(() => {
    if (!supabase || !user) return;
    let cancelled = false;

    (async () => {
      setResultsLoading(true);
      setJustSignedOut(false);
      // Also the retry for games whose upload failed while signed in: they were
      // parked on the device and go up on the next sign-in or app open.
      // Not on staging: test games stay on the device (see recordResult).
      const migrated = isStagingMode() ? 0 : await pushLocalResults(user.id);
      if (cancelled) return;
      if (migrated > 0) {
        setJustMigrated(migrated);
        setDeviceResults([]);
      }

      const [nextProfile, nextResults] = await Promise.all([
        fetchProfile(user.id),
        fetchResults(user.id),
      ]);
      if (cancelled) return;
      setCloudProfile(nextProfile);
      setCloudResults(nextResults);
      setResultsLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [supabase, user]);

  const profile = user ? cloudProfile : null;
  const results = useMemo(
    () => (user ? mergeResults(cloudResults, deviceResults) : deviceResults),
    [user, cloudResults, deviceResults]
  );

  const recordResult = useCallback(
    async (draft: NewGameResult) => {
      const result: GameResult = { ...draft, attempt: nextAttempt(results, draft.gameNo) };
      // Staging uses the live database: a test game must not become the
      // account's first attempt of the day, so it only stays on the device.
      if (user && !isStagingMode()) {
        const saved = await saveResult(user.id, result);
        if (saved) {
          setCloudResults((prev) => [saved, ...prev]);
          return;
        }
        // Offline, or Supabase said no: park it on the device rather than lose
        // the game. The sign-in effect pushes it up next time the app opens.
        console.warn("Saving to the account failed; keeping the game on this device.");
      }
      setDeviceResults(saveLocalResult(result));
    },
    [results, user]
  );

  const signInWithGoogle = useCallback(async () => {
    if (!supabase) return { error: "Las cuentas no están configuradas." };
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: getAuthRedirectUrl() },
    });
    return { error: error?.message ?? null };
  }, [supabase]);

  const signInWithApple = useCallback(async () => {
    if (!supabase) return { error: "Las cuentas no están configuradas." };
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "apple",
      options: { redirectTo: getAuthRedirectUrl() },
    });
    return { error: error?.message ?? null };
  }, [supabase]);

  const signInWithEmail = useCallback(
    async (email: string) => {
      if (!supabase) return { error: "Las cuentas no están configuradas." };
      const { error } = await supabase.auth.signInWithOtp({
        email,
        options: { emailRedirectTo: getAuthRedirectUrl() },
      });
      return { error: error?.message ?? null };
    },
    [supabase]
  );

  const signOut = useCallback(async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
    setUser(null);
    setCloudProfile(null);
    setCloudResults([]);
    setJustMigrated(0);
    setJustSignedOut(true);
    setDeviceResults(listLocalResults());
  }, [supabase]);

  const grantStubSubscription = useCallback(
    async (active: boolean) => {
      if (!user) return;
      const ok = await setSubscriptionStub(active);
      if (!ok) return;
      setCloudProfile(await fetchProfile(user.id));
    },
    [user]
  );

  const value: AccountValue = useMemo(
    () => ({
      accountsEnabled,
      loading,
      signedIn: Boolean(user),
      userId: user?.id ?? null,
      email: user?.email ?? null,
      displayName:
        profile?.displayName ??
        (user?.user_metadata?.full_name as string | undefined) ??
        user?.email?.split("@")[0] ??
        null,
      profile,
      results,
      resultsLoading,
      isSubscriber: profile?.isSubscriber ?? false,
      justMigrated,
      justSignedOut,
      // The stub only exists off production so nobody can hand themselves a
      // subscription on pasalacabra.com before Stripe is wired.
      canStubSubscription: Boolean(user) && (isStagingMode() || import.meta.env.VITE_ALLOW_SUB_STUB === "true"),
      recordResult,
      signInWithGoogle,
      signInWithApple,
      signInWithEmail,
      signOut,
      grantStubSubscription,
    }),
    [
      accountsEnabled,
      loading,
      user,
      profile,
      results,
      resultsLoading,
      justMigrated,
      justSignedOut,
      recordResult,
      signInWithGoogle,
      signInWithApple,
      signInWithEmail,
      signOut,
      grantStubSubscription,
    ]
  );

  return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}
