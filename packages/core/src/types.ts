export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type FlagKind = 'boolean' | 'string' | 'number' | 'json';

export type ConditionOp =
  | 'is_one_of'
  | 'is_not_one_of'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'greater_than'
  | 'greater_or_equal'
  | 'less_than'
  | 'less_or_equal'
  | 'version_at_least'
  | 'version_below'
  | 'before'
  | 'after';

/** One check against an attribute of the person or request being evaluated. */
export interface Condition {
  attribute: string;
  op: ConditionOp | (string & {});
  values: Array<string | number | boolean>;
  /** String checks ignore letter case when true. */
  ignoreCase?: boolean;
  /** Flips the result of the check. */
  negate?: boolean;
}

/** A named, reusable group of people: everyone on its list, and everyone for whom all conditions hold. */
export interface Audience {
  key: string;
  conditions: Condition[];
  /** IDs of people who are in the audience whatever the conditions say. */
  members?: string[];
  /** The attribute the list is matched against. The person's ID (targetingKey) unless set. */
  memberAttribute?: string;
}

/** What a matching rule hands out: one value, or several by weight. */
export type Serve = { value: string } | { split: Array<{ value: string; weight: number }> };

export type RuleType = 'everyone' | 'users' | 'audience' | 'percentage';

export interface Rule {
  id: string;
  type: RuleType;
  /** Extra conditions that must all hold, whatever the rule type. */
  conditions?: Condition[];
  /** Audience keys; the person must be in every one. */
  audiences?: string[];
  /** For `users`: targeting keys that match. */
  users?: string[];
  /** For `percentage`: 0 to 100, two decimals honoured. */
  percentage?: number;
  /** Attribute that keeps a person in the same bucket. Defaults to targetingKey. */
  bucketBy?: string;
  /** Hash salt. Defaults to the flag key, so flags roll out independently. */
  salt?: string;
  /** Defaults to the flag's `matchValue`. */
  serve?: Serve;
  /**
   * Slices of people the rule is limited to: the person's bucket for each salt (0..9999, by `bucketBy`)
   * must be in [from, to). Used for tests that must not share people (exclusion groups) and for people
   * kept out of every test (a holdout). Someone outside a slice skips the rule; if no later rule matches,
   * the answer carries `excluded: true` so SDKs leave the person out of the test's results.
   */
  slices?: RuleSlice[];
}

export interface RuleSlice {
  salt: string;
  from: number;
  to: number;
}

/** Another flag that must give one of these values before this flag's rules are looked at. */
export interface Prerequisite {
  /** Key of the other flag, in the same environment. */
  flag: string;
  /** Value keys of the other flag that let this one go on. */
  values: string[];
}

export interface FlagConfig {
  key: string;
  kind: FlagKind;
  enabled: boolean;
  /** Every value this flag can return, by value key. */
  values: Record<string, JsonValue>;
  /** Value key served while the flag is switched off. */
  offValue: string;
  /** Value key served to "everyone else" when no rule matches. */
  defaultValue: string;
  /** Value key served by a matching rule that names no value of its own. */
  matchValue: string;
  rules: Rule[];
  /**
   * Flags that must be switched on and give one of the listed values first. When one does not,
   * this flag serves its off value with the reason PREREQUISITE_FAILED. Absent or empty: none.
   */
  prerequisites?: Prerequisite[];
  /**
   * False keeps this flag out of answers given to browser and mobile apps (browser SDK keys):
   * they get FLAG_NOT_FOUND, as if it did not exist. Absent or true: browser apps can ask for it.
   */
  browser?: boolean;
}

/** Everything one environment needs to evaluate its flags. */
export interface Ruleset {
  version: number;
  flags: Record<string, FlagConfig>;
  audiences: Record<string, Audience>;
}

export interface EvaluationContext {
  /** Stable identifier of the person, device or website being evaluated. */
  targetingKey?: string;
  [attribute: string]: unknown;
}

/** Reason and error codes follow the OpenFeature specification. */
export type Reason = 'DISABLED' | 'TARGETING_MATCH' | 'SPLIT' | 'DEFAULT' | 'ERROR' | 'PREREQUISITE_FAILED';
export type ErrorCode = 'FLAG_NOT_FOUND' | 'TYPE_MISMATCH' | 'GENERAL';

/** One thing a rule looked at, and whether this person passed it. */
export type TraceCheck =
  | { kind: 'condition'; condition: Condition; actual: unknown; passed: boolean }
  | { kind: 'audience'; audience: string; known: boolean; passed: boolean; /** Set when the audience has a list: whether this person is on it. */ listed?: boolean; conditions: Array<{ condition: Condition; actual: unknown; passed: boolean }> }
  | { kind: 'users'; targetingKey: unknown; passed: boolean }
  | { kind: 'percentage'; bucketBy: string; bucketValue: string | undefined; bucket: number | undefined; threshold: number; percentage: number; passed: boolean }
  | { kind: 'slice'; salt: string; bucket: number | undefined; from: number; to: number; passed: boolean };

/** What happened at one rule, in the order the rules were tried. Rules after the deciding one are not listed. */
export interface TraceStep {
  ruleIndex: number;
  ruleId?: string;
  type: Rule['type'];
  matched: boolean;
  checks: TraceCheck[];
}

export interface Resolution<T = JsonValue> {
  value: T;
  /** Key of the served value; absent when the caller's fallback was returned. */
  valueKey?: string;
  reason: Reason;
  errorCode?: ErrorCode;
  errorMessage?: string;
  /** Rule that decided the outcome, for "why did I get this" explanations. */
  ruleId?: string;
  ruleIndex?: number;
  /** The person's rollout bucket (0..9999) when a percentage rule was consulted. */
  bucket?: number;
  /** With PREREQUISITE_FAILED: the prerequisite flag that did not give a listed value. */
  prerequisite?: string;
  /** True when a rule's slice kept this person out (another test's people, or the holdout) and no later rule matched. */
  excluded?: boolean;
}

/** What one prerequisite gave this person, for "why this value" explanations. */
export interface PrerequisiteTrace {
  flag: string;
  /** Value keys that would have let the flag go on. */
  values: string[];
  /** Value key the prerequisite gave; absent when it does not exist or is broken. */
  got?: string;
  reason: Reason;
  passed: boolean;
}
