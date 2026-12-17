import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { formatDateTime, formatNumber } from "../../utils/format.js";
import Field from "../Field.jsx";
import Icon from "../Icon.jsx";
import { useUI } from "../UIProvider.jsx";
import { monthCode, som } from "./common.jsx";

// Ставка — с дробной частью: 0,5 % округлённое до целых читалось бы как «1 %».
export const pct = (n) => `${formatNumber(n, { max: 2 })} %`;
const monthLabel = (ym) => String(ym || "").split("-").slice(0, 2).reverse().join(".");

/** История ставок, от старых к новым. */
export function useTaxRates(revision) {
  const [rates, setRates] = useState(null);
  const load = () => api.get("/finance/tax-rates/").then((r) => setRates(r.data.results || r.data)).catch(() => setRates([]));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [revision]);
  return [rates, load];
}

/** Ставка месяца и та, что была до неё. */
export function rateAt(rates, month) {
  const upto = (rates || []).filter((r) => r.valid_from <= month);
  return { now: upto[upto.length - 1], before: upto[upto.length - 2] };
}

/** Строка «Главного»: какой налог в прибыли, с какого месяца и какой был раньше. */
export function TaxLine({ period, tax, revision, onOpen }) {
  const { t } = useTranslation();
  const [rates] = useTaxRates(revision);
  if (!rates) return null;
  const { now, before } = rateAt(rates, period.date_to.slice(0, 7));
  return (
    <button type="button" className="tax-line" onClick={onOpen}>
      <span>
        <strong>{now ? t(now.basis === "CASH" ? "taxRates.lineRateCash" : "taxRates.lineRate", { rate: pct(now.rate) }) : t("taxRates.lineNone")}</strong>
        {now && <span className="muted">{[t("taxRates.since", { month: monthLabel(now.valid_from) }), before && t("taxRates.before", { rate: pct(before.rate) })].filter(Boolean).join(", ")}</span>}
      </span>
      <span>{t("taxRates.forPeriod", { sum: som(tax) })} <Icon name="chevron-right" size={14} /></span>
    </button>
  );
}

// Налог с выручки: ставка с месяцем начала (D-10). Новая не трогает прошлые
// месяцы, ошибочную можно исправить в её же записи — если месяц не закрыт.
// Меняет администратор; инвестор и бухгалтер видят ставку, историю и кто менял.
export default function TaxSettings({ rates, onReload, revision, readOnly, onChanged }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const list = rates || [];
  const current = rateAt(list, monthCode()).now;
  const [draft, setDraft] = useState(null);       // null — форма закрыта
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState([]);
  const rateInput = useRef(null);
  useEffect(() => {
    api.get("/audit/logs/", { params: { kind: "tax", page_size: 20 } }).then((r) => setLog(r.data.results || [])).catch(() => setLog([]));
  }, [rates, revision]);
  useEffect(() => { if (draft) rateInput.current?.focus(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [!!draft]);

  const same = draft && list.find((r) => r.valid_from === draft.valid_from);
  const was = draft && rateAt(list, draft.valid_from).now;
  const set = (patch) => setDraft({ ...draft, ...patch });
  const done = (text) => { setDraft(null); onReload(); onChanged?.(); toast(text); };
  const fail = (e) => toast(apiError(e, t("common.error")), "error");

  async function save() {
    if (!draft.valid_from || draft.rate === "") return toast(t("taxRates.needBoth"), "error");
    // Ничего не поменяли — нечего ни пересчитывать, ни отправлять инвестору.
    if (same && Number(same.rate) === Number(draft.rate) && same.basis === draft.basis) return setDraft(null);
    // Прошлые месяцы уже кто-то видел в отчётах — о пересчёте предупреждаем.
    if (draft.valid_from < monthCode()) {
      const ok = await confirm(t("taxRates.confirmPast", { month: monthLabel(draft.valid_from), was: pct(was?.rate || 0), rate: pct(draft.rate) }));
      if (!ok) return undefined;
    }
    setBusy(true);
    const body = { valid_from: draft.valid_from, rate: draft.rate, basis: draft.basis };
    try {
      await (same ? api.patch(`/finance/tax-rates/${same.id}/`, body) : api.post("/finance/tax-rates/", body));
      done(t("taxRates.added"));
    } catch (e) { fail(e); } finally { setBusy(false); }
    return undefined;
  }
  async function remove(rate) {
    if (!(await confirm(t("taxRates.confirmDelete", { month: monthLabel(rate.valid_from) })))) return;
    api.delete(`/finance/tax-rates/${rate.id}/`).then(() => done(t("common.saved"))).catch(fail);
  }

  return (
    <div>
      <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>{t("taxRates.hint")}</p>
      {rates && !list.length && <p className="muted">{t("taxRates.empty")}</p>}
      {[...list].reverse().map((rate) => (
        <div key={rate.id} className="crow" style={{ borderBottom: "1px solid var(--hairline)" }}>
          <span>
            <strong>{pct(rate.rate)}</strong> {t("taxRates.since", { month: monthLabel(rate.valid_from) })}
            {rate === current && <span className="badge ok" style={{ marginLeft: 8 }}>{t("taxRates.now")}</span>}
            <div className="muted" style={{ fontSize: 12 }}>{t(`taxRates.basis_${rate.basis || "ACCRUAL"}`)}</div>
          </span>
          {!readOnly && (
            <span className="row" style={{ gap: 4, margin: 0 }}>
              <button type="button" className="ghost" aria-label={t("taxRates.edit", { month: monthLabel(rate.valid_from) })}
                onClick={() => setDraft({ valid_from: rate.valid_from, rate: String(Number(rate.rate)), basis: rate.basis })}><Icon name="pencil" size={16} /></button>
              <button type="button" className="ghost" aria-label={t("common.delete")} onClick={() => remove(rate)}><Icon name="trash" size={16} /></button>
            </span>
          )}
        </div>
      ))}
      {!readOnly && !draft && (
        <button type="button" style={{ marginTop: 14 }} onClick={() => setDraft({ valid_from: monthCode(), rate: "", basis: current?.basis || "ACCRUAL" })}>{t("taxRates.change")}</button>
      )}
      {draft && (
        <>
          <div className="row" style={{ gap: 10, alignItems: "flex-end", marginTop: 14, flexWrap: "wrap" }}>
            <Field style={{ margin: 0, width: 110 }} label={t("taxRates.rate")}>
              <input ref={rateInput} type="number" inputMode="decimal" step="0.01" min="0" max="100" value={draft.rate} placeholder={was ? String(Number(was.rate)) : "0"}
                onChange={(e) => set({ rate: e.target.value })} onKeyDown={(e) => e.key === "Enter" && save()} />
            </Field>
            <Field style={{ margin: 0, width: 170 }} label={t("taxRates.validFrom")}>
              <input type="month" value={draft.valid_from} onChange={(e) => set({ valid_from: e.target.value })} />
            </Field>
            <Field style={{ margin: 0, width: 260 }} label={t("taxRates.basis")}>
              <select value={draft.basis} onChange={(e) => set({ basis: e.target.value })}>
                <option value="ACCRUAL">{t("taxRates.basis_ACCRUAL")}</option>
                <option value="CASH">{t("taxRates.basis_CASH")}</option>
              </select>
            </Field>
            <button type="button" disabled={busy} onClick={save}>{t("common.save")}</button>
            <button type="button" className="secondary" onClick={() => setDraft(null)}>{t("common.cancel")}</button>
          </div>
          <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>{t("taxRates.basisHint")}</p>
        </>
      )}
      {log.length > 0 && (
        <details className="rc-more" style={{ marginTop: 14 }} open={readOnly}>
          <summary>{t("taxRates.log")}</summary>
          {log.map((row) => (
            <div key={row.id} className="tax-log"><span>{row.action}</span><span className="muted">{[row.username, formatDateTime(row.created_at)].filter(Boolean).join(" · ")}</span></div>
          ))}
        </details>
      )}
    </div>
  );
}
