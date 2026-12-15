import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileAsync, atomicWriteFileNoFollowStreamed } from "../../config/atomic-write";
import { getConfigDir } from "../../config/paths";
import { baseProviderLabel } from "../../providers/label";
import {
  currentUsageLogRevision, usageFileRevision, usageLogIdentityKey, usageLogRevisionKey,
  type PersistedUsageEntry, type UsageLogRevision,
} from "../../usage/log";
import {
  scanUsageLedgerCooperatively, USAGE_LEDGER_BOUNDARY_DIGEST_BYTES, UsageLedgerRebuildRequiredError,
} from "../../usage/ledger-scanner";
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
type Checkpoint = { identity: string; size: number; offset: number; digest: string };
type Snapshot = {
  version: 1;
  timeZone: string;
  checkpoint: Checkpoint & { revision: string };
  // Both positions describe identical totals. Only the one matching the active file is usable.
  replacement?: Checkpoint;
  retainedHistory?: true;
  incomplete: boolean;
  totals: Counters;
  providerTotals: Record<string, Counters>;
  providers: Record<string, ProviderDay[]>;
};
type SnapshotState = { path: string; snapshot?: Snapshot; flight?: Promise<Snapshot> };
let active: SnapshotState | undefined;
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
  return !!value && typeof value.identity === "string" && Number.isSafeInteger(value.size)
    && Number.isSafeInteger(value.offset) && value.offset >= 0 && value.offset <= value.size
    && typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest);
}

function load(path: string): Snapshot | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
    if (value.version !== 1 || typeof value.timeZone !== "string" || !validCheckpoint(value.checkpoint)
      || typeof value.checkpoint.revision !== "string" || (value.replacement && !validCheckpoint(value.replacement))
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

function persist(owner: SnapshotState, value: Snapshot): void {
  atomicWriteFileNoFollowStreamed(owner.path, fd => writeFileSync(fd, JSON.stringify(value)));
  owner.snapshot = value;
}

function dayFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
}

function dayWindow(today: string): string {
  const date = new Date(today + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - 29);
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

function refresh(owner: SnapshotState, now: number, mode: "fresh" | "rebuild" | "snapshot"): Promise<Snapshot> {
  const observed = currentUsageLogRevision();
  const identity = usageLogIdentityKey(observed);
  const revision = usageLogRevisionKey(observed);
  const prior = owner.snapshot;
  if (prior?.checkpoint.revision === revision) return Promise.resolve(prior);
  const size = observed?.size ?? 0;
  const original = prior?.checkpoint;
  const replacement = prior?.replacement;
  const rotated = replacement?.identity === identity && size >= replacement.size;
  const append = rotated ? replacement
    : original?.identity === identity && size > original.size && original.offset > 0 ? original : undefined;
  const canServeCached = prior && (mode === "snapshot"
    || (mode === "rebuild" && original?.identity === identity && size === original.size));
  if (prior?.retainedHistory && !append) {
    // An external rewrite cannot be reconciled to retired rows. Keep their only surviving totals.
    if (mode !== "fresh") return Promise.resolve({ ...prior, incomplete: true });
    return Promise.reject(new UsageLedgerRebuildRequiredError("content_changed"));
  }
  const pending = owner.flight ??= (async () => {
    // Give an interactive read a chance to return before the scan's first chunk.
    if (mode === "snapshot" && prior) await Bun.sleep(0);
    let result: Snapshot;
    try {
      result = await build(now, append ? prior : undefined, append);
    } catch (error) {
      // A published rotation is the only surviving record of the discarded rows.
      if (!(error instanceof UsageLedgerRebuildRequiredError) || !append || rotated || prior?.retainedHistory) throw error;
      result = await build(now);
    }
    if (rotated || prior?.retainedHistory) result.retainedHistory = true;
    if (active === owner) {
      // ACL hardening on Windows can take seconds. Keep the event loop free while it runs.
      await atomicWriteFileAsync(owner.path, JSON.stringify(result));
      owner.snapshot = result;
    }
    return result;
  })().finally(() => { owner.flight = undefined; });
  if (canServeCached) {
    void pending.catch(() => undefined);
    return Promise.resolve(prior);
  }
  return pending;
}

export async function refreshProviderUsageSnapshot(): Promise<void> {
  await refresh(state(), Date.now(), "fresh");
}

/** Persist both positions before allowing the raw ledger rename. */
export function prepareProviderUsageTrim(source: UsageLogRevision, replacementPath: string, removedBytes: number): void {
  const owner = state();
  const snapshot = owner.snapshot;
  if (!snapshot || snapshot.checkpoint.revision !== usageLogRevisionKey(source)) {
    throw new UsageLedgerRebuildRequiredError("content_changed");
  }
  const replacement = usageFileRevision(replacementPath);
  const offset = snapshot.checkpoint.offset - removedBytes;
  if (!replacement || offset <= 0 || replacement.size !== source.size - removedBytes) {
    throw new UsageLedgerRebuildRequiredError("boundary_mismatch");
  }
  const length = Math.min(offset, USAGE_LEDGER_BOUNDARY_DIGEST_BYTES);
  const bytes = Buffer.allocUnsafe(length);
  const fd = openSync(replacementPath, "r");
  try {
    if (readSync(fd, bytes, 0, length, offset - length) !== length) {
      throw new UsageLedgerRebuildRequiredError("boundary_mismatch");
    }
  } finally { closeSync(fd); }
  persist(owner, { ...snapshot, replacement: {
    identity: usageLogIdentityKey({ ...replacement, path: source.path }),
    size: replacement.size,
    offset,
    digest: createHash("sha256").update(bytes).digest("hex"),
  } });
}

export async function readProviderDailyUsage(
  provider: string, ids: string[], now = Date.now(), mode: "rebuild" | "snapshot" = "rebuild",
) {
  const snapshot = await refresh(state(), now, mode);
  const today = dayFormatter(snapshot.timeZone).format(now);
  const floor = dayWindow(today);
  const names = new Set(ids.filter(id => ids.indexOf(id) === ids.lastIndexOf(id)));
  const days = Object.hasOwn(snapshot.providers, provider) ? snapshot.providers[provider]! : [];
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
    totals: Object.hasOwn(snapshot.providerTotals, provider) ? snapshot.providerTotals[provider]! : emptyCounters(),
    usageIncomplete: snapshot.incomplete,
  };
}
