import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import DrillPanel from "../components/finance/DrillPanel.jsx";
import { num, som, today } from "../components/finance/common.jsx";
import LoadError from "../components/LoadError.jsx";
import ReceiptCard from "../components/ReceiptCard.jsx";
import { PaymentBadge } from "../components/StatusBadge.jsx";
import { useUI } from "../components/UIProvider.jsx";
import { formatDate, formatDateTime, formatTime } from "../utils/format.js";

const EVERY = 60000;

// Продажи глазами инвестора: идут или нет, сколько и что именно. Только
// просмотр; сама обновляется раз в минуту, пока страница на экране.
export default function InvestorSales() {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [failed, setFailed] = useState(false);
  const [span, setSpan] = useState(null);      // период, который разбираем по чекам
  const [receipt, setReceipt] = useState(null);

  function load() {
    Promise.all([
      api.get("/finance/sales-pulse/"),
      api.get("/sales/receipts/", { params: { ordering: "-created_at", page_size: 20 } }),
    ]).then(([pulse, list]) => {
      setData(pulse.data);
      setRows(list.data.results || []);
      setFailed(false);
    }).catch(() => setFailed(true));
  }
  useEffect(() => {
    load();
    const tick = () => { if (!document.hidden) load(); };
    const id = setInterval(tick, EVERY);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", tick); };
  }, []);

  async function openReceipt(id) {
    try { setReceipt((await api.get(`/sales/receipts/${id}/`)).data); } catch (e) { toast(apiError(e, t("common.error")), "error"); }
  }
  const head = <h1>{t("invSales.title")}</h1>;
  if (!data) return <>{head}{failed ? <LoadError onRetry={load} /> : <p className="muted">{t("common.loading")}</p>}</>;

  const { last } = data;
  const ago = last && (last.at && new Date(last.at).toLocaleDateString("sv-SE") === today()
    ? t("invSales.lastToday", { time: formatTime(last.at), sum: som(last.total) })
    : t("invSales.lastOn", { date: formatDateTime(last.at), sum: som(last.total) }));
  const status = !last ? t("invSales.never") : data.today.receipts ? t("invSales.going") : t("invSales.noneToday");
  const tile = (label, part) => (
    <button type="button" className="stat fin-tile" onClick={() => setSpan(part)}>
      <span className="label">{label}</span>
      <span className="value">{som(part.revenue)}</span>
      <span className="muted sub">{t("fin3.receiptsN", { n: part.receipts })}</span>
    </button>
  );
  const max = Math.max(1, ...data.days.map((d) => Number(d.revenue)));
  return (
    <>
      {head}
      <p className="muted">{t("invSales.hint")}</p>
      <div className="fin-stack">
        {failed && <p className="fin-alert">{t("invSales.stale")}</p>}
        <p className={data.today.receipts ? "fin-ok" : "fin-alert"} role="status"><strong>{status}</strong> {ago}</p>
        <div className="stat-grid sales-tiles">
          {tile(t("invSales.today"), data.today)}
          {tile(t("invSales.yesterday"), data.yesterday)}
          {tile(t("invSales.week"), data.week)}
          {tile(t("invSales.month"), data.month)}
        </div>
        <div className="fin-two">
          <section className="card">
            <h3>{t("invSales.byDay")}</h3>
            <div className="sales-days">
              {data.days.map((d) => (
                <button type="button" key={d.date_from} onClick={() => setSpan(d)}>
                  <span>{formatDate(d.date_from).slice(0, 5)}</span>
                  <span className="fin-bar"><span style={{ width: `${(Math.max(0, Number(d.revenue)) / max) * 100}%` }} /></span>
                  <span className={Number(d.revenue) ? "" : "muted"}>{num(d.revenue)}</span>
                  <span className="muted">{d.receipts || "—"}</span>
                </button>
              ))}
            </div>
            <p className="muted" style={{ fontSize: 13, margin: "10px 0 0" }}>{t("invSales.byDayHint")}</p>
          </section>
          <section className="card">
            <h3>{t("invSales.recent")}</h3>
            {!rows.length && <p className="muted">{t("invSales.never")}</p>}
            {rows.map((r) => (
              <div className="bills-row sales-row" key={r.id}>
                <div>
                  <button type="button" className="ghost bills-link" onClick={() => openReceipt(r.id)}>{t("order.sale", { n: r.order_number })}</button>
                  <span className="muted">{[formatDateTime(r.created_at), r.client_name].filter(Boolean).join(" · ")}</span>
                </div>
                {r.status === "CANCELLED" && r.payment_status !== "REFUNDED" ? <span className="badge red">{t("order.cancelled")}</span> : <PaymentBadge status={r.payment_status} />}
                <strong className="bills-sum">{som(r.total_price)}</strong>
              </div>
            ))}
          </section>
        </div>
      </div>
      {span && (
        <DrillPanel key={`${span.date_from}/${span.date_to}`} target={{ report: "pnl", line: "revenue" }} period={span}
          canOpen={(link) => link.type === "receipt"} onClose={() => setSpan(null)} onOpenLink={(link) => openReceipt(link.id)} />
      )}
      {receipt && <ReceiptCard receipt={receipt} onClose={() => setReceipt(null)} onChange={(r) => setReceipt(r || null)} />}
    </>
  );
}
