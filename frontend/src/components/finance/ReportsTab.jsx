import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { formatDate } from "../../utils/format.js";
import { isCanceled, useLatest } from "../../utils/latest.js";
import FinanceStatement from "../FinanceStatement.jsx";
import Icon from "../Icon.jsx";
import LoadError from "../LoadError.jsx";
import { Amount, num, rowLabel, Segmented, signed, som } from "./common.jsx";

function Table({ title, column, rows, report, onDrill, total, noDrill }) {
  const { t } = useTranslation();
  return (
    <section className="card fin-table">
      <table>
        <thead><tr><th scope="col">{title}</th><th scope="col" className="r">{column}</th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const label = rowLabel(t, report, r);
            return (
              <tr key={r.key} className={`k-${r.kind || "row"}${r.info ? " info" : ""}`}>
                <th scope="row" className={r.level ? `l${r.level}` : ""}>{label}</th>
                <td className="r"><Amount value={r.amount} label={label} onClick={noDrill ? null : () => onDrill(report, r.key)} /></td>
              </tr>
            );
          })}
        </tbody>
        {total && (
          <tfoot><tr><th scope="row">{total.label}</th><td className="r">
            <Amount value={total.amount} label={total.label} onClick={() => onDrill(report, total.key)} />
          </td></tr></tfoot>
        )}
      </table>
    </section>
  );
}

export default function ReportsTab({ form, onForm, period, label, revision, onDrill }) {
  const { t } = useTranslation();
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);
  const [byMonths, setByMonths] = useState(false);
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
          <Table title={t("fin3.cashFor", { period: label })} column={t("fin3.som")} rows={visible(ready.rows)} report="cash-flow" onDrill={onDrill} />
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
              <div className="crow mat-result"><strong>{t("fin3.cashFlowTotal")}</strong><strong>{signed(ready.bridge.net_cash_flow)}</strong></div>
            </div>
          </details>
        </>
      )}

      {ready && form === "balance" && (
        <>
          <div className="fin-two">
            <Table title={t("fin3.whatWeHave")} column={t("fin3.onDate", { date: formatDate(ready.as_of) })} rows={ready.assets}
              report="balance" onDrill={onDrill} total={{ key: "assets_total", label: t("fin3.assetsTotal"), amount: ready.assets_total }} />
            <Table title={t("fin3.whereFrom")} column={t("fin3.onDate", { date: formatDate(ready.as_of) })}
              rows={[
                ...ready.liabilities,
                { key: "equity_total", label: t("fin3.ownerEquity"), amount: ready.equity_total, kind: "subtotal" },
                ...ready.equity.map((r) => ({ ...r, level: 1 })),
              ]}
              report="balance" onDrill={onDrill} total={{ key: "sources_total", label: t("fin3.total"), amount: ready.sources_total }} />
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
