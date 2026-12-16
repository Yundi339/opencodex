import { useEffect, useRef, useState } from "react";
import { useI18n, useT } from "../../i18n/shared";
import { formatTokenCount } from "../../provider-workspace/usage";
import { useDataSurface } from "../../data-surface";
import { readJsonOrThrow } from "../../fetch-json";

type Source = { kind: "loopback" | "configured" | "environment" | "unknown"; keyId?: string; requests: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; totalTokens: number };
type Day = { day: string; requests: number; inputTokens: number; outputTokens: number; totalTokens: number; sources: Source[] };
type Data = { days: Day[]; keys: Array<{ id: string; name: string }>; usageIncomplete: boolean; refreshing?: boolean };

const DAILY_PAGE_SIZE = 30;
const REFRESHING_RETRY_MS = 2_000;

export default function ProviderDailyUsage({ apiBase, provider, targetKey }: {
  apiBase: string;
  provider: string;
  targetKey?: string;
}) {
  const t = useT();
  const { locale } = useI18n();
  const resourceKey = "ocx.provider-daily-usage.v1:" + JSON.stringify([apiBase, targetKey, provider]);
  const { data, state, refresh } = useDataSurface<Data>(resourceKey, [apiBase, targetKey, provider],
    async signal => {
      const response = await fetch(`${apiBase}/api/keys?providerUsage=${encodeURIComponent(provider)}`, { signal });
      const value = await readJsonOrThrow<Data>(response);
      if (!value || !Array.isArray(value.days) || !Array.isArray(value.keys)) throw new Error("Invalid provider usage response");
      return value;
    },
    { sessionCacheKey: resourceKey, staleAfterMs: 5_000, deadlineMs: 10_000,
      isEmpty: value => value.days.length === 0 },
  );
  // The server answers before a long ledger scan ends; ask again until it has the final counts.
  useEffect(() => {
    if (!data?.refreshing || state.refreshing) return;
    const timer = window.setTimeout(() => refresh(), REFRESHING_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [data, state.refreshing, refresh]);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const pageCount = data ? Math.max(1, Math.ceil(data.days.length / DAILY_PAGE_SIZE)) : 1;
  // Clamp instead of writing state during render: a shorter refetch lands the view on the
  // last valid page without an extra render pass.
  const safePage = Math.min(page, pageCount);
  const visibleDays = data ? data.days.slice((safePage - 1) * DAILY_PAGE_SIZE, safePage * DAILY_PAGE_SIZE) : [];
  const pageRequests = visibleDays.reduce((sum, day) => sum + day.requests, 0);
  const pageTokens = visibleDays.reduce((sum, day) => sum + day.totalTokens, 0);
  const selected = data?.days.find(day => day.day === selectedDay);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (selected && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [selected]);
  const label = (source: Source) => source.kind === "loopback" ? t("usageV2.providerDailyLocal")
    : source.kind === "environment" ? t("usageV2.providerDailyEnv")
    : source.kind === "configured" ? (() => {
      const key = data?.keys.find(item => item.id === source.keyId);
      if (!key) return t("usageV2.providerDailyUnknown");
      return data?.keys.filter(item => item.name === key.name).length === 1 ? key.name : `${key.name} (${key.id})`;
    })()
    : t("usageV2.providerDailyUnknown");
  return <div className="pws-usage-block">
    <h3 className="pws-section-title">{t("usageV2.daysTitle")}</h3>
    {data?.refreshing && <p role="status" className="muted">{t("usageV2.providerDailyCounting")}</p>}
    {state.showError ? <p role="alert">{t("usageV2.providerDailyError")}</p> : !data ? <p>{t("common.loading")}</p>
      : data.days.length === 0 ? !data.refreshing && <p className="muted">{t("usageV2.noRecordedUse")}</p> : <div className="tbl-wrap"><table className="pws-model-table">
        <thead><tr><th>{t("usageV2.colDay")}</th><th className="num">{t("usageV2.colRequests")}</th><th className="num">{t("usageV2.tokensTotal")}</th></tr></thead>
        <tbody>{visibleDays.map(day => <tr key={day.day}><td><button type="button" className="pws-model-expand" onClick={() => setSelectedDay(day.day)}>{day.day}</button></td><td className="num">{day.requests.toLocaleString(locale)}</td><td className="num mono" title={day.totalTokens.toLocaleString(locale)}>{formatTokenCount(day.totalTokens, locale)}</td></tr>)}</tbody>
        <tfoot><tr><td className="muted">{t("usageV2.pageTotal")}</td><td className="num">{pageRequests.toLocaleString(locale)}</td><td className="num mono" title={pageTokens.toLocaleString(locale)}>{formatTokenCount(pageTokens, locale)}</td></tr></tfoot>
      </table></div>}
    {data && data.days.length > 0 && pageCount > 1 && <div style={{ display: "flex", gap: "8px", alignItems: "center", marginTop: "8px" }}>
      <button type="button" className="btn btn-ghost btn-sm" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>{t("usageV2.prevPage")}</button>
      <span className="muted">{t("usageV2.pageIndicator", { page: safePage, pages: pageCount })}</span>
      <button type="button" className="btn btn-ghost btn-sm" disabled={safePage >= pageCount} onClick={() => setPage(safePage + 1)}>{t("usageV2.nextPage")}</button>
    </div>}
    {data?.usageIncomplete && <p role="status">{t("usageV2.providerDailyIncomplete")}</p>}
    {selected && <dialog ref={dialog} className="modal-overlay" onClose={() => setSelectedDay(null)} aria-label={selected.day}>
      <button type="button" className="modal-backdrop-dismiss" tabIndex={-1} aria-label={t("common.close")} onClick={() => setSelectedDay(null)} />
      <div className="modal-card" role="document" style={{ width: "min(720px, 100%)", maxWidth: "none" }}>
      <h3>{selected.day}</h3>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>{t("usageV2.source")}</th><th className="num">{t("usageV2.colRequests")}</th><th className="num">{t("usageV2.tokensInput")}</th><th className="num">{t("usageV2.tokensOutput")}</th><th className="num">{t("usageV2.tokensTotal")}</th></tr></thead>
        <tbody>{selected.sources.map(source => <tr key={JSON.stringify([source.kind, source.keyId])}><td>{label(source)}</td><td className="num">{source.requests.toLocaleString(locale)}</td><td className="num mono" title={t("usageV2.tokensInputValue", { input: source.inputTokens.toLocaleString(locale), cached: source.cachedInputTokens.toLocaleString(locale) })}>{t("usageV2.tokensInputValue", { input: formatTokenCount(source.inputTokens, locale), cached: formatTokenCount(source.cachedInputTokens, locale) })}</td><td className="num mono" title={source.outputTokens.toLocaleString(locale)}>{formatTokenCount(source.outputTokens, locale)}</td><td className="num mono" title={source.totalTokens.toLocaleString(locale)}>{formatTokenCount(source.totalTokens, locale)}</td></tr>)}</tbody>
      </table></div>
      <div className="modal-actions"><button type="button" className="btn btn-ghost" onClick={() => setSelectedDay(null)}>{t("common.close")}</button></div>
      </div>
    </dialog>}
  </div>;
}
