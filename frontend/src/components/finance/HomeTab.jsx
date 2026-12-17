import { useTranslation } from "react-i18next";

import { formatDate, formatMoney } from "../../utils/format.js";
import DailyProfitChart from "../DailyProfitChart.jsx";
import Hint from "../Hint.jsx";
import Bills from "./Bills.jsx";
import Receivables from "./Receivables.jsx";
import ProfitSplit from "./ProfitSplit.jsx";
import { TaxLine } from "./TaxSettings.jsx";
import { Amount, num, rowLabel, signed, som } from "./common.jsx";

// «Главное»: пять цифр, куда ушли деньги и сколько их стало.
export default function HomeTab({ data, period, code, revision, readOnly, onDrill, onReport, onChanged, onOpenSupply, onOpenPerson, onOpenReceipt, onOpenTax }) {
  const { t } = useTranslation();
  const tile = (label, value, sub, report, line, tone, hint) => (
    <div className="fin-tile-wrap">
      <button type="button" className="stat fin-tile" onClick={() => onDrill(report, line)}>
        <span className="label">{label}</span>
        <span className="value" style={tone ? { color: `var(--${tone}-ink)` } : undefined}>{formatMoney(value)}</span>
        <span className="muted sub">{sub}</span>
      </button>
      {hint && <Hint text={hint} />}
    </div>
  );
  const maxSpent = Math.max(1, ...data.spent.map((r) => Number(r.amount)));
  const [year, part] = code.split("-");
  const month = part && part[0] !== "q" ? Number(part) : null;
  return (
    <div className="fin-stack">
      <div className="stat-grid">
        {tile(t("fin3.revenue"), data.revenue, t("fin3.receiptsN", { n: data.receipts }), "pnl", "revenue", null, t("fin3.hintRevenue"))}
        {tile(t("fin3.profit"), data.net_profit, t("fin3.afterTax"), "pnl", "net", Number(data.net_profit) >= 0 ? "ok" : "danger", t("fin3.hintProfit"))}
        {tile(
          data.as_of < new Date().toLocaleDateString("sv-SE") ? t("fin3.cashOn", { date: formatDate(data.as_of) }) : t("fin3.cashNow"),
          data.cash, data.cash_by_account.map((a) => `${a.label} ${num(a.amount)}`).join(" · "),
          "balance", "cash", Number(data.cash) < 0 ? "danger" : null)}
        {tile(t("fin3.owedToUs"), data.owed_to_us, t("fin3.owedToUsSub"), "balance", "receivables", Number(data.owed_to_us) > 0 ? "accent" : null)}
        {tile(t("fin3.weOwe"), data.we_owe, t("fin3.weOweSub"), "balance", "liabilities_total", Number(data.we_owe) > 0 ? "danger" : null)}
      </div>

      <TaxLine period={period} tax={data.tax} revision={revision} onOpen={onOpenTax} />

      {Math.abs(Number(data.gap)) >= 1 && (
        <button type="button" className="fin-alert" onClick={() => onReport("balance")}>
          {t("fin3.gapWarning", { sum: som(Math.abs(Number(data.gap))) })}
        </button>
      )}

      <Receivables revision={revision} readOnly={readOnly} onChanged={onChanged} onOpenReceipt={onOpenReceipt} />

      <Bills period={period} revision={revision} readOnly={readOnly} onChanged={onChanged} onOpenSupply={onOpenSupply} />

      <ProfitSplit period={period} revision={revision} onOpen={onOpenPerson} />

      <div className="fin-two">
        <section className="card">
          <h3>{t("fin3.whereMoney")}</h3>
          {data.spent.length === 0 && <p className="muted">{t("fin3.noSpent")}</p>}
          <div className="fin-bars">
            {data.spent.map((r) => (
              <div key={r.key}>
                <div className="fin-bar-row">
                  <span>{rowLabel(t, "cash-flow", r)}</span>
                  <Amount value={r.amount} label={r.label} onClick={() => onDrill("cash-flow", r.key)} />
                </div>
                <div className="fin-bar"><div style={{ width: `${Math.max(2, (Number(r.amount) / maxSpent) * 100)}%` }} /></div>
              </div>
            ))}
          </div>
          <div className="crow mat-result"><strong>{t("fin3.spentTotal")}</strong><strong>{som(data.spent_total)}</strong></div>
        </section>

        <section className="card">
          <h3>{t("fin3.moneyForPeriod")}</h3>
          <div className="fin-three">
            <div><span>{t("fin3.onDate", { date: formatDate(period.date_from) })}</span><strong>{num(data.cash_opening)}</strong></div>
            <div className={Number(data.cash_change) >= 0 ? "up" : "down"}><span>{t("fin3.change")}</span><strong>{signed(data.cash_change)}</strong></div>
            <div className="now"><span>{data.as_of < period.date_to ? t("fin3.now") : t("fin3.onDate", { date: formatDate(data.as_of) })}</span><strong>{num(data.cash_closing)}</strong></div>
          </div>
          <p style={{ margin: "14px 0" }}>
            {t("fin3.profitVsCash", { profit: som(data.net_profit), cash: `${signed(data.cash_change)} сом` })}
          </p>
          <button type="button" className="secondary" onClick={() => onReport("cash-flow")}>{t("fin3.openCashFlow")} →</button>
          <div className="crow mat-result" style={{ marginTop: 16 }}>
            <span>{t("fin3.canDistribute")}<Hint text={t("fin3.hintDistribute")} /></span>
            <strong><Amount value={data.available.available} label={t("fin3.canDistribute")} onClick={() => onDrill("balance", "retained")} /></strong>
          </div>
        </section>
      </div>

      {/* График — для разбора месяца, а не для каждого дня: по нажатию. */}
      {month && (
        <details className="rc-more">
          <summary>{t("finance.dailyTitle")}</summary>
          <DailyProfitChart year={Number(year)} month={month} reloadKey={revision} />
        </details>
      )}
    </div>
  );
}
