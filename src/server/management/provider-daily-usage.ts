import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileAsync } from "../../config/atomic-write";
import { getConfigDir } from "../../config/paths";
import { baseProviderLabel } from "../../providers/label";
import {
  currentUsageLogRevision, usageLogIdentityKey, usageLogRevisionKey, type PersistedUsageEntry,
} from "../../usage/log";
import { scanUsageLedgerCooperatively, UsageLedgerRebuildRequiredError } from "../../usage/ledger-scanner";
import { cacheTokensFromUsage, usageAttributions } from "../../usage/summary";
import { usageDisplayTotalTokens } from "../../usage/totals";

type Counters = {
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
};
export type ProviderDaySource = Counters & { kind: "loopback" | "configured" | "environment" | "unknown"; keyId?: string };
export type ProviderDay = Counters & { day: string; sources: ProviderDaySource[] };
type Checkpoint = { identity: string; revision: string; size: number; offset: number; digest: string };
type Snapshot = {
  version: 1;
  timeZone: string;
  checkpoint: Checkpoint;
  incomplete: boolean;
  totals: Counters;
  providerTotals: Record<string, Counters>;
  providers: Record<string, ProviderDay[]>;
};
type SnapshotState = { path: string; snapshot?: Snapshot; flight?: Promise<Snapshot> };
let active: SnapshotState | undefined;

/** Days kept per provider. The panel pages through them 30 at a time. */
const DAILY_WINDOW_DAYS = 90;

export function clearProviderDailyUsageCacheForTests(): void { active = undefined; }

const counterNames = ["requests", "inputTokens", "cachedInputTokens", "outputTokens", "totalTokens"] as const;
const emptyCounters = (): Counters => ({ requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 });
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

function add(target: Counters, values: Counters): void {
  for (const key of counterNames) target[key] += values[key];
}

function validCounters(value: Counters): boolean {
  return !!value && counterNames.every(key => Number.isFinite(value[key]) && value[key] >= 0);
}

function validCheckpoint(value: Checkpoint): boolean {
  return !!value && typeof value.identity === "string" && typeof value.revision === "string" && Number.isSafeInteger(value.size)
    && Number.isSafeInteger(value.offset) && value.offset >= 0 && value.offset <= value.size
    && typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest);
}

function load(path: string): Snapshot | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
    if (value.version !== 1 || typeof value.timeZone !== "string" || !validCheckpoint(value.checkpoint)
      || typeof value.incomplete !== "boolean" || !validCounters(value.totals)
      || !value.providerTotals || !Object.values(value.providerTotals).every(validCounters)
      || !value.providers || Array.isArray(value.providers)) return undefined;
    for (const days of Object.values(value.providers)) {
      if (!Array.isArray(days) || days.some(day => !validCounters(day) || !/^\d{4}-\d{2}-\d{2}$/.test(day.day)
        || !Array.isArray(day.sources) || day.sources.some(source => !validCounters(source)
          || !["loopback", "configured", "environment", "unknown"].includes(source.kind)
          || (source.keyId !== undefined && typeof source.keyId !== "string")))) return undefined;
    }
    return value;
  } catch { return undefined; }
}

function state(): SnapshotState {
  const path = join(getConfigDir(), "usage-totals-snapshot.json");
  if (active?.path !== path) active = { path, snapshot: load(path) };
  return active;
}

function dayFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
}

function dayWindow(today: string): string {
  const date = new Date(today + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - (DAILY_WINDOW_DAYS - 1));
  return date.toISOString().slice(0, 10);
}

function foldEntry(snapshot: Snapshot, day: string | undefined, entry: PersistedUsageEntry): void {
  const grouped = new Map<string, Counters>();
  for (const item of usageAttributions(entry)) {
    const label = baseProviderLabel(item.provider);
    let counts = grouped.get(label);
    if (!counts) grouped.set(label, counts = { ...emptyCounters(), requests: 1 });
    counts.inputTokens += num(item.usage?.inputTokens);
    counts.cachedInputTokens += num(cacheTokensFromUsage(item.usage).read);
    counts.outputTokens += num(item.usage?.outputTokens);
    counts.totalTokens += num(usageDisplayTotalTokens(item.usage, item.totalTokens));
  }
  snapshot.totals.requests++;
  const kind = entry.admissionKind === "loopback" || entry.admissionKind === "environment"
    ? entry.admissionKind : entry.admissionKind === "configured" && entry.apiKeyId ? "configured" : "unknown";
  const keyId = kind === "configured" ? entry.apiKeyId : undefined;
  for (const [label, counts] of grouped) {
    add(snapshot.totals, { ...counts, requests: 0 });
    add(snapshot.providerTotals[label] ??= emptyCounters(), counts);
    if (!day) continue;
    const days = snapshot.providers[label] ??= [];
    let bucket = days.find(row => row.day === day);
    if (!bucket) days.push(bucket = { ...emptyCounters(), day, sources: [] });
    let source = bucket.sources.find(row => row.kind === kind && row.keyId === keyId);
    if (!source) bucket.sources.push(source = { ...emptyCounters(), kind, ...(keyId ? { keyId } : {}) });
    add(bucket, counts);
    add(source, counts);
  }
}

async function build(now: number, base?: Snapshot, from?: Checkpoint): Promise<Snapshot> {
  const timeZone = base?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const format = dayFormatter(timeZone);
  const floor = dayWindow(format.format(now));
  const totals = base ? { ...base.totals } : emptyCounters();
  const providerTotals: Snapshot["providerTotals"] = Object.assign(Object.create(null), structuredClone(base?.providerTotals ?? {}));
  const providers: Snapshot["providers"] = Object.assign(Object.create(null), structuredClone(base?.providers ?? {}));
  const result: Snapshot = { version: 1, timeZone, totals, providerTotals, providers, incomplete: false,
    checkpoint: { identity: "", revision: "", size: 0, offset: 0, digest: "" } };
  const scan = await scanUsageLedgerCooperatively({
    ...(from && from.offset > 0 ? {
      startAtBytes: from.offset,
      expectedIdentityKey: from.identity,
      expectedProcessedThroughDigest: from.digest,
    } : {}),
    onEntry(entry) {
      const timestamp = new Date(entry.timestamp);
      const day = Number.isFinite(timestamp.getTime()) ? format.format(timestamp) : undefined;
      foldEntry(result, day && day >= floor ? day : undefined, entry);
    },
  });
  for (const [label, days] of Object.entries(providers)) {
    providers[label] = days.filter(day => day.day >= floor).sort((a, b) => b.day.localeCompare(a.day));
  }
  result.checkpoint = {
    identity: usageLogIdentityKey(scan.revision),
    revision: usageLogRevisionKey(scan.revision),
    size: scan.revision?.size ?? 0,
    offset: scan.processedThroughBytes,
    digest: scan.processedThroughDigest,
  };
  result.incomplete = !!base?.incomplete || scan.oversizedRows > 0;
  return result;
}

/**
 * Bring the snapshot up to the current ledger, sharing one scan between callers.
 *
 * Appends fold into the stored totals. Any other change, including a size-limit trim, recounts
 * the rows that are still in the ledger, which is what every other usage view reports too.
 */
function refresh(owner: SnapshotState, now: number): Promise<Snapshot> {
  const observed = currentUsageLogRevision();
  const prior = owner.snapshot;
  if (prior?.checkpoint.revision === usageLogRevisionKey(observed)) return Promise.resolve(prior);
  const from = prior?.checkpoint;
  const appended = !!from && from.identity === usageLogIdentityKey(observed)
    && (observed?.size ?? 0) > from.size && from.offset > 0;
  return owner.flight ??= (async () => {
    let result: Snapshot;
    try {
      result = await build(now, appended ? prior : undefined, appended ? from : undefined);
    } catch (error) {
      if (!(error instanceof UsageLedgerRebuildRequiredError) || !appended) throw error;
      result = await build(now);
    }
    if (active === owner) {
      owner.snapshot = result;
      // ACL hardening on Windows can take seconds. Keep the event loop free while it runs.
      await atomicWriteFileAsync(owner.path, JSON.stringify(result));
    }
    return result;
  })().finally(() => { owner.flight = undefined; });
}

/**
 * Daily usage of one configured provider.
 *
 * A first scan of a large ledger takes far longer than a request may. After `waitMs` this answers
 * with the last committed snapshot (or no days at all) and `refreshing: true`; the scan goes on
 * and a later read returns its result.
 */
export async function readProviderDailyUsage(
  provider: string, ids: string[], now = Date.now(), waitMs?: number,
) {
  const owner = state();
  const pending = refresh(owner, now);
  let current: Snapshot | undefined;
  if (waitMs === undefined) current = await pending;
  else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<undefined>(resolve => { timer = setTimeout(resolve, waitMs, undefined); });
    // Losing the race must not turn a later scan failure into an unhandled rejection.
    pending.catch(() => undefined);
    try { current = await Promise.race([pending, expired]); } finally { clearTimeout(timer); }
  }
  const snapshot = current ?? owner.snapshot;
  if (!snapshot) return { days: [], totals: emptyCounters(), usageIncomplete: false, refreshing: true };
  // The ledger folds account-qualified names into their provider; look the provider up the same way.
  const label = baseProviderLabel(provider);
  const today = dayFormatter(snapshot.timeZone).format(now);
  const floor = dayWindow(today);
  const names = new Set(ids.filter(id => ids.indexOf(id) === ids.lastIndexOf(id)));
  const days = Object.hasOwn(snapshot.providers, label) ? snapshot.providers[label]! : [];
  return {
    days: days.filter(day => day.day >= floor && day.day <= today).map(day => {
      const sources = new Map<string, ProviderDaySource>();
      for (const raw of day.sources) {
        const recognized = raw.kind !== "configured" || (raw.keyId !== undefined && names.has(raw.keyId));
        const kind = recognized ? raw.kind : "unknown";
        const keyId = recognized ? raw.keyId : undefined;
        const key = JSON.stringify([kind, keyId]);
        let source = sources.get(key);
        if (!source) sources.set(key, source = { ...emptyCounters(), kind, ...(keyId ? { keyId } : {}) });
        add(source, raw);
      }
      return { ...day, sources: [...sources.values()] };
    }),
    totals: Object.hasOwn(snapshot.providerTotals, label) ? snapshot.providerTotals[label]! : emptyCounters(),
    usageIncomplete: snapshot.incomplete,
    refreshing: current === undefined,
  };
}
