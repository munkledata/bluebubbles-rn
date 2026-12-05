import { useEffect, useRef, useState } from 'react';
import { logger } from '@core/secure';
import { getRawDatabase } from './database';

export interface ReactiveState<T> {
  data: T | null;
  isLoading: boolean;
  error: Error | null;
}

/** An injected DEV fixture can subscribe without replacing the production database singleton. */
export type ReactiveSubscribe = (tables: readonly string[], onChange: () => void) => () => void;

// Coalesce a burst of writes (e.g. a sync batch fires the reactive callback many
// times) into a single re-query.
const DEBOUNCE_MS = 24;
// A sustained sync can keep resetting the short debounce forever. Force one refresh per bounded
// window so the inbox/progress UI cannot remain stale until the final write happens to stop.
const MAX_WAIT_MS = 250;

/**
 * Runs `run()` once, then re-runs it (debounced) whenever any of `tables`
 * mutates — using op-sqlite's `reactiveExecute` purely as a change trigger (a
 * cheap sentinel query whose result we ignore). This keeps full typing: `run` is
 * any async function (a Drizzle call or `db.all` raw SQL). Unsubscribes on
 * unmount.
 *
 * Writes must flush op-sqlite's pending reactive queries for this to fire; the
 * drizzle adapter in db/database.ts does that automatically after each write.
 *
 * Pass `deps` for inputs that should re-create the subscription/query. `run` is
 * read from a ref, so it need not be memoized. GOTCHA: on a deps change, `data`
 * KEEPS the previous deps' result until the new query resolves (deliberate — a
 * reset here would flash a loading state on every pagination limit grow). Key
 * the consuming component if it must never render stale data (the chat screen
 * does this — see `screenKey` in app/(app)/chat/[guid].tsx).
 *
 * `options.enabled` (default true) gates the whole thing: when false, neither the
 * initial exec nor the reactive subscription runs (data null, isLoading false) —
 * so e.g. a bubble with no URL doesn't open a url_previews subscription. Flipping
 * it true later starts the query/subscription normally.
 *
 * `options.paused` (default false) keeps the current data and the subscription but stops
 * re-running the query on table changes; one re-run happens on resume if anything changed
 * meanwhile. For a screen that is covered by another one: its rows cannot be seen, and each
 * re-run costs the JS thread the screen on top is using.
 *
 * `options.minRefreshIntervalMs` replaces the short debounce with one re-run per interval, for
 * an expensive whole-chat aggregate that need not follow every write of a sync burst.
 */
export function useReactiveQuery<T>(
  run: () => Promise<T>,
  tables: string[],
  deps: unknown[] = [],
  options: {
    enabled?: boolean;
    subscribe?: ReactiveSubscribe;
    paused?: boolean;
    minRefreshIntervalMs?: number;
  } = {},
): ReactiveState<T> {
  const enabled = options.enabled !== false;
  const injectedSubscribe = options.subscribe;
  const [state, setState] = useState<ReactiveState<T>>({
    data: null,
    isLoading: enabled,
    error: null,
  });
  const runRef = useRef(run);
  runRef.current = run;
  const paused = options.paused === true;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const resumeRef = useRef<(() => void) | null>(null);
  const minRefreshIntervalMs = options.minRefreshIntervalMs;
  const tablesKey = tables.join(',');

  useEffect(() => {
    if (!enabled) {
      // Idle state; the functional update bails (same object) when already idle.
      // This synchronous transition is the hook's explicit public gate: consumers must stop
      // seeing cached data as soon as a query is disabled, before any async callback can run.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState((s) =>
        s.data === null && !s.isLoading && s.error === null
          ? s
          : { data: null, isLoading: false, error: null },
      );
      return;
    }
    // Re-entering from the disabled-idle state (data null, not loading): reflect the
    // in-flight initial exec so consumers reading isLoading see a real loading state.
    // On a normal enabled mount isLoading is already true, so this bails (same object).
    setState((s) =>
      s.data === null && !s.isLoading && s.error === null
        ? { data: null, isLoading: true, error: null }
        : s,
    );
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
    let executing = false;
    let refreshQueued = false;
    let changedWhilePaused = false;

    const exec = async (): Promise<void> => {
      if (executing) {
        refreshQueued = true;
        return;
      }
      executing = true;
      do {
        refreshQueued = false;
        try {
          const data = await runRef.current();
          if (!cancelled) setState({ data, isLoading: false, error: null });
        } catch (e) {
          if (!cancelled) {
            setState({
              data: null,
              isLoading: false,
              error: e instanceof Error ? e : new Error(String(e)),
            });
          }
        }
      } while (refreshQueued && !cancelled);
      executing = false;
    };
    const flushScheduled = (): void => {
      if (timer) clearTimeout(timer);
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      timer = null;
      maxWaitTimer = null;
      void exec();
    };
    const schedule = (): void => {
      if (cancelled) return;
      if (pausedRef.current) {
        changedWhilePaused = true;
        return;
      }
      if (minRefreshIntervalMs != null) {
        timer ??= setTimeout(flushScheduled, minRefreshIntervalMs);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(flushScheduled, DEBOUNCE_MS);
      maxWaitTimer ??= setTimeout(flushScheduled, MAX_WAIT_MS);
    };

    resumeRef.current = (): void => {
      if (cancelled || !changedWhilePaused) return;
      changedWhilePaused = false;
      void exec();
    };

    void exec(); // initial load, immediate

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = injectedSubscribe
        ? injectedSubscribe(tablesKey.split(','), schedule)
        : getRawDatabase().reactiveExecute({
            query: 'SELECT 1',
            arguments: [],
            fireOn: tablesKey.split(',').map((table) => ({ table })),
            callback: schedule,
          });
    } catch (e) {
      logger.debug('[db] reactive subscribe failed', e);
    }

    return () => {
      cancelled = true;
      resumeRef.current = null;
      if (timer) clearTimeout(timer);
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      unsubscribe?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tablesKey, enabled, injectedSubscribe, minRefreshIntervalMs, ...deps]);

  useEffect(() => {
    if (!paused) resumeRef.current?.();
  }, [paused]);

  return state;
}
