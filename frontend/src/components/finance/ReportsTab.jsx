import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { formatDate } from "../../utils/format.js";
import { isCanceled, useLatest } from "../../utils/latest.js";
import FinanceStatement from "../FinanceStatement.jsx";
import Icon from "../Icon.jsx";
import LoadError from "../LoadError.jsx";
import OpeningCash from "./OpeningCash.jsx";
import { Amount, num, rowLabel, Segmented, signed, som } from "./common.jsx";

// Вложенное в активы стоит в ОДДС с явным плюсом (D-244).
const plus = (report, key) => report === "cash-flow" && /^(section:)?investing/.test(key);

// `compare` — Баланс: рядом с концом периода стоит начало и изменение, чтобы
// было видно, во что превратились деньги. `extra(row)` — что дописать в строку.
function Table({ title, column, rows, report, onDrill, total, noDrill, compare, extra }) {
  const { t } = useTranslation();
  const before = (r) => compare && (
    <>
      <td className="r was">{num(r.start)}</td>
      <td className={`r diff${Number(r.change) ? "" : " muted"}`}>{Number(r.change) ? signed(r.change) : "—"}</td>
    </>
  );
  return (
    <section className="card fin-table">
      <table>
        <thead><tr>
          <th scope="col">{title}</th>
          {compare && <><th scope="col" className="r was">{compare}</th><th scope="col" className="r">{t("fin3.change")}</th></>}
          <th scope="col" className="r">{column}</th>
        </tr></thead>
        <tbody>
          {rows.map((r) => {
            const label = rowLabel(t, report, r);
            return (
              <tr key={r.key} className={`k-${r.kind || "row"}${r.info ? " info" : ""}`}>
                <th scope="row" className={r.level ? `l${r.level}` : ""}>{label}{extra?.(r)}</th>
                {before(r)}
                <td className="r"><Amount value={r.amount} label={label} sign={plus(report, r.key)} onClick={noDrill ? null : () => onDrill(report, r.key)} /></td>
              </tr>
            );
          })}
        </tbody>
        {total && (
          <tfoot><tr><th scope="row">{total.label}</th>{before(total)}<td className="r">
            <Amount value={total.amount} label={total.label} onClick={() => onDrill(report, total.key)} />
          </td></tr></tfoot>
        )}
      </table>
    </section>
  );
}

/** Под строкой ОДДС: сколько по этой статье начислено в ОПиУ и откуда остаток. */
function CashNote({ row, info, readOnly, onOpening }) {
  const { t } = useTranslation();
  if (row.key === "opening") {
    const state = info.typed ? t("fin3.openingTyped") : info.has_history ? t("fin3.openingFromPrev") : t("fin3.openingNone");
    return (
      <small>
        {state}
        {!readOnly && !info.closed && !info.future && (
          <> · <button type="button" className="ghost fin-inline" onClick={onOpening}>{info.typed || info.has_history ? t("fin3.openingEdit") : t("fin3.openingEnter")}</button></>
        )}
      </small>
    );
  }
  if (row.key === "section:investing" && Number(row.amount)) return <small>{t("fin3.investDeducted")}</small>;
  if (row.pnl === undefined || Math.abs(Number(row.pnl) - Number(row.amount)) < 0.01) return null;
  return <small>{t("fin3.inPnl", { sum: num(row.pnl) })}</small>;
}

/** Формула: из чего складывается поток и остаток на конец. */
function Formula({ f }) {
  const { t } = useTranslation();
  // «+ −14 800» читается с трудом: минус слагаемого уходит в знак действия.
  const flip = { "+": "−", "−": "+" };
  const part = (sign, key, value, strong) => (
    <span className={strong ? "res" : ""}>
      <i>{Number(value) < 0 && flip[sign] ? flip[sign] : sign}</i><b>{num(flip[sign] ? Math.abs(Number(value)) : value)}</b><small>{t(`fin3.f_${key}`)}</small></span>
  );
  const outside = Number(f.outside) !== 0;
  return (
    <section className="card fin-formula" aria-label={t("fin3.formulaTitle")}>
      <h3>{t("fin3.formulaTitle")}</h3>
      <div>{part("", "operating", f.operating)}{part("−", "investing", f.investing)}{part("+", "financing", f.financing)}{part("=", "net", f.net, true)}</div>
      <div>{part("", "opening", f.opening)}{part("+", "net", f.net)}{outside && part("+", "outside", f.outside)}{part("=", "closing", f.closing, true)}</div>
      {Number(f.investing) !== 0 && <p className="muted">{t("fin3.investNote")}</p>}
    </section>
  );
}

export default function ReportsTab({ form, onForm, period, label, revision, readOnly, onDrill, onChanged }) {
  const { t } = useTranslation();
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);
  const [byMonths, setByMonths] = useState(false);
  const [opening, setOpening] = useState(false);
  const next = useLatest();

  function load() {
    setFailed(false);
    setData(null);
    api.get("/finance/statement/", { params: { report: form, ...period }, signal: next() })
      .then((r) => setData(r.data))
      .catch((e) => { if (!isCanceled(e)) setFailed(true); });
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [form, period.date_from, period.date_to, revision]);

  const ready = data?.report === form ? data : null;
  const moved = (key) => ({ start: ready[`${key}_start`], change: Number(ready[key]) - Number(ready[`${key}_start`]) });
  const visible = (rows) => rows.filter((r) => all || r.always || !r.zero);
  const hidden = ready?.rows ? ready.rows.filter((r) => r.zero && !r.always).length : 0;

  return (
    <div className="fin-stack">
      <div className="row" style={{ justifyContent: "space-between", gap: 10, margin: 0, flexWrap: "wrap" }}>
        <Segmented
          label={t("fin3.reportForm")} value={form} onChange={onForm}
          options={[
            { key: "pnl", label: t("fin3.formPnlSub") },
            { key: "cash-flow", label: t("fin3.formCashSub") },
            { key: "balance", label: t("fin3.formBalance") },
          ]}
        />
        <button type="button" className={byMonths ? "" : "secondary"} aria-pressed={byMonths} onClick={() => setByMonths(!byMonths)}>
          {t("fin3.byMonths")}
        </button>
      </div>

      {failed && <LoadError onRetry={load} />}
      {!failed && !ready && <p className="muted">{t("common.loading")}</p>}

      {ready && form === "pnl" && (
        <>
          <Table title={t("fin3.pnlFor", { period: label })} column={t("fin3.som")} rows={visible(ready.rows)} report="pnl" onDrill={onDrill} />
          <p className="muted" style={{ margin: 0 }}>{t("fin3.pnlNote")}</p>
        </>
      )}

      {ready && form === "cash-flow" && (
        <>
          <Table title={t("fin3.cashFor", { period: label })} column={t("fin3.som")} rows={visible(ready.rows)} report="cash-flow" onDrill={onDrill}
            extra={(r) => <CashNote row={r} info={ready.opening_info} readOnly={readOnly} onOpening={() => setOpening(true)} />} />
          <Formula f={ready.formula} />
          {opening && <OpeningCash info={ready.opening_info} period={period} onClose={() => setOpening(false)} onSaved={onChanged} />}
          {Math.abs(Number(ready.unmatched_transfers)) >= 1 && (
            <p className="fin-alert">{t("fin3.unmatched", { sum: som(Math.abs(Number(ready.unmatched_transfers))) })}</p>
          )}
          <details className="card">
            <summary className="fin-summary">
              {t("fin3.whyDiffer", { profit: num(ready.bridge.net_profit), cash: signed(ready.bridge.net_cash_flow) })}
            </summary>
            <div style={{ marginTop: 10 }}>
              {ready.bridge.rows.filter((r) => r.always || !r.zero).map((r) => (
                <div className="crow" key={r.key}>
                  <span className="k">{t(`fin3.bridge.${r.key}`, { defaultValue: r.label })}</span>
                  <span>{r.always ? num(r.amount) : signed(r.amount)}</span>
                </div>
              ))}
              <div className="crow mat-result"><strong>{t("fin3.f_net")}</strong><strong>{signed(ready.bridge.net_cash_flow)}</strong></div>
            </div>
          </details>
        </>
      )}

      {ready && form === "balance" && (
        <>
          <div className="fin-stack">
            <Table title={t("fin3.whatWeHave")} compare={t("fin3.onDate", { date: formatDate(ready.start_on) })} column={t("fin3.onDate", { date: formatDate(ready.as_of) })} rows={ready.assets}
              report="balance" onDrill={onDrill} total={{ key: "assets_total", label: t("fin3.assetsTotal"), amount: ready.assets_total, ...moved("assets_total") }} />
            <Table title={t("fin3.whereFrom")} compare={t("fin3.onDate", { date: formatDate(ready.start_on) })} column={t("fin3.onDate", { date: formatDate(ready.as_of) })}
              rows={[
                ...ready.liabilities,
                { key: "equity_total", label: t("fin3.ownerEquity"), amount: ready.equity_total, kind: "subtotal", ...moved("equity_total") },
                ...ready.equity.map((r) => ({ ...r, level: 1 })),
              ]}
              report="balance" onDrill={onDrill} total={{ key: "sources_total", label: t("fin3.total"), amount: ready.sources_total, ...moved("sources_total") }} />
          </div>
          {ready.balanced ? (
            <p className="fin-ok"><Icon name="check-circle" size={18} />{" "}
              {t("fin3.balanced", { assets: num(ready.assets_total), liab: num(ready.liabilities_total), equity: num(ready.equity_total) })}
            </p>
          ) : (
            <div className="fin-alert">
              <strong>{t("fin3.notBalanced", { sum: som(Math.abs(Number(ready.gap))) })}</strong>
              {ready.gap_parts.map((g) => (
                <div key={g.key}>{t(`fin3.gap.${g.key}`, { defaultValue: g.label })}: {signed(g.amount)}</div>
              ))}
            </div>
          )}
        </>
      )}

      {ready && hidden > 0 && (
        <button type="button" className="ghost" style={{ alignSelf: "flex-start" }} onClick={() => setAll(!all)}>
          {all ? t("fin3.hideZero") : t("fin3.showAll", { n: hidden })}
        </button>
      )}

      {byMonths && (form === "balance"
        ? <p className="muted">{t("fin3.balanceIsMoment")}</p>
        : <><FinanceStatement kind={form} />{form === "cash-flow" && <FinanceStatement kind="bridge" />}</>)}
    </div>
  );
}
