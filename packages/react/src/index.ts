'use client';
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { NOOP_PROVIDER, OpenFeature, type EvaluationContext, type JsonValue, type ResolutionDetails } from '@openfeature/web-sdk';
import { FlagdockWebProvider, type AnswersSource, type FlagdockAnswers, type FlagdockWebOptions } from '@flagdock/web';

export { FlagdockWebProvider, type AnswersSource, type FlagdockAnswers, type FlagdockWebOptions };

export interface FlagdockProviderProps extends Omit<FlagdockWebOptions, 'key'> {
  /** A browser SDK key (`hbf_web_…`). Called `sdkKey` because React keeps `key` for itself. */
  sdkKey?: string;
  /** Who is using the page: `targetingKey` plus any attributes your rules look at. Changing it fetches new answers. */
  context?: EvaluationContext;
  /** A provider you made yourself, instead of `sdkKey` and the options. */
  provider?: FlagdockWebProvider;
  /** The OpenFeature domain to register under. Leave it out to be OpenFeature's default provider. */
  domain?: string;
  children?: ReactNode;
}

interface Binding {
  provider: FlagdockWebProvider;
  domain: string | undefined;
}

const FlagdockContext = createContext<Binding | null>(null);

/** JSON with object keys sorted, so a context rebuilt on every render does not look like a change. */
function stableJson(value: unknown): string {
  return JSON.stringify(value ?? {}, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/**
 * Makes Flagdock available to the components inside it. Put it near the top of the app.
 *
 * Flags can be read in the very first render, also on the server, when the page was given
 * `bootstrap` answers or the browser saved answers for this person on an earlier visit. The
 * provider is also registered with OpenFeature, so `OpenFeature.getClient()` works alongside the hooks.
 */
export function FlagdockProvider(props: FlagdockProviderProps): ReactNode {
  const { children, context = {}, domain, provider: given, sdkKey, ...options } = props;
  const contextJson = stableJson(context);

  // Made once per mount, and primed at once, so the first render already has answers when there are some.
  const [provider] = useState(() => {
    if (!given && !sdkKey) throw new Error('FlagdockProvider needs sdkKey (a browser SDK key) or provider');
    const p = given ?? new FlagdockWebProvider({ key: sdkKey!, ...options });
    p.prime(context);
    return p;
  });
  const [binding] = useState<Binding>(() => ({ provider, domain }));

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const ctx = JSON.parse(contextJson) as EvaluationContext;
    const registered = domain ? OpenFeature.getProvider(domain) : OpenFeature.getProvider();
    if (registered !== provider) {
      // The context first, so the provider starts with the right person.
      void (domain ? OpenFeature.setContext(domain, ctx) : OpenFeature.setContext(ctx));
      void (domain ? OpenFeature.setProvider(domain, provider) : OpenFeature.setProvider(provider));
    } else {
      void (domain ? OpenFeature.setContext(domain, ctx) : OpenFeature.setContext(ctx));
    }
    return () => {
      mounted.current = false;
      // React may unmount and mount again straight away (Strict Mode), so only close if it stays unmounted.
      setTimeout(() => {
        if (mounted.current) return;
        const current = domain ? OpenFeature.getProvider(domain) : OpenFeature.getProvider();
        if (current === provider) void (domain ? OpenFeature.setProvider(domain, NOOP_PROVIDER) : OpenFeature.setProvider(NOOP_PROVIDER));
        else void provider.onClose();
      }, 0);
    };
  }, [provider, domain, contextJson]);

  return createElement(FlagdockContext.Provider, { value: binding }, children);
}

function useBinding(hook: string): Binding {
  const binding = useContext(FlagdockContext);
  if (!binding) throw new Error(`${hook} must be used inside <FlagdockProvider>`);
  return binding;
}

/** Re-renders the component whenever the answers or the provider's state change. */
function useVersion(provider: FlagdockWebProvider): number {
  const version = useRef(0);
  const subscribe = useCallback(
    (onChange: () => void) =>
      provider.subscribe(() => {
        version.current++;
        onChange();
      }),
    [provider],
  );
  const read = () => version.current;
  return useSyncExternalStore(subscribe, read, read);
}

export type FlagValue = boolean | string | number | JsonValue;

/** Widens literal types, so `useFlag('x', false)` gives a `boolean`, not `false`. */
type Widen<T> = T extends boolean ? boolean : T extends string ? string : T extends number ? number : T;

export interface FlagDetails<T> {
  value: T;
  /** The value's key, such as `on` or `b`; missing when the default was used. */
  variant?: string;
  /** Why: TARGETING_MATCH, SPLIT, DEFAULT, DISABLED, CACHED (saved answers, the server has not replied yet), STALE (the server cannot be reached) or ERROR. */
  reason?: string;
  errorCode?: string;
  errorMessage?: string;
  /** True when this is the default you passed in, because there was no usable answer. */
  isDefault: boolean;
}

function resolve<T extends FlagValue>(provider: FlagdockWebProvider, key: string, fallback: T): ResolutionDetails<T> {
  switch (typeof fallback) {
    case 'boolean':
      return provider.resolveBooleanEvaluation(key, fallback) as ResolutionDetails<T>;
    case 'string':
      return provider.resolveStringEvaluation(key, fallback) as ResolutionDetails<T>;
    case 'number':
      return provider.resolveNumberEvaluation(key, fallback) as ResolutionDetails<T>;
    default:
      return provider.resolveObjectEvaluation(key, fallback as JsonValue) as ResolutionDetails<T>;
  }
}

/**
 * A flag's value and why. The kind of flag is taken from the default: `false` reads a boolean flag,
 * `''` a string, `0` a number, `{}` or `[]` a JSON flag. While the person changes, the previous value
 * stays on screen until the new answers arrive, instead of flashing the default.
 */
export function useFlagDetails<T extends FlagValue>(flagKey: string, defaultValue: T): FlagDetails<Widen<T>> {
  const { provider } = useBinding('useFlagDetails');
  useVersion(provider);
  const last = useRef<FlagDetails<Widen<T>> | undefined>(undefined);
  const r = resolve(provider, flagKey, defaultValue);
  const isDefault = r.reason === 'ERROR';
  if (isDefault && provider.answersSource === undefined && last.current && !last.current.isDefault) return last.current;
  const details: FlagDetails<Widen<T>> = {
    value: r.value as Widen<T>,
    isDefault,
    ...(r.variant !== undefined ? { variant: r.variant } : {}),
    ...(r.reason !== undefined ? { reason: r.reason } : {}),
    ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
    ...(r.errorMessage !== undefined ? { errorMessage: r.errorMessage } : {}),
  };
  last.current = details;
  return details;
}

/** A flag's value, or `defaultValue` when there is no usable answer. See `useFlagDetails`. */
export function useFlag<T extends FlagValue>(flagKey: string, defaultValue: T): Widen<T> {
  return useFlagDetails(flagKey, defaultValue).value;
}

export interface FlagdockState {
  provider: FlagdockWebProvider;
  /** True once there are answers to read, from the server, storage or the page. */
  ready: boolean;
  /** True while the server cannot be reached and the last known answers are shown. */
  stale: boolean;
  /** Where the answers came from. */
  source: AnswersSource | undefined;
  /** Reports a goal event for the current person, such as `track('order-completed', order.total)`. */
  track: (eventName: string, value?: number) => void;
  /** Fetches the answers again now. */
  refresh: () => Promise<void>;
}

/** The provider and its state, for loading screens, banners and goal events. */
export function useFlagdock(): FlagdockState {
  const { provider } = useBinding('useFlagdock');
  useVersion(provider);
  const track = useCallback(
    (eventName: string, value?: number) => provider.track(eventName, undefined, value !== undefined ? { value } : {}),
    [provider],
  );
  const refresh = useCallback(() => provider.refresh(), [provider]);
  return { provider, ready: provider.answersSource !== undefined, stale: provider.isStale, source: provider.answersSource, track, refresh };
}
