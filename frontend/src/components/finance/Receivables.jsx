import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { formatDate } from "../../utils/format.js";
import PaymentOrderModal from "../PaymentOrderModal.jsx";
import { som } from "./common.jsx";

// «Ждём оплату»: проданы по счёту, товар отдан, поручения ещё нет. Выручкой
// станут, когда оплату подтвердят.
export default function Receivables({ revision, readOnly, onChanged, onOpenReceipt }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState([]);
  const [paying, setPaying] = useState(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    api.get("/sales/receipts/", { params: { awaits: 1, ordering: "created_at", page_size: 200 } })
      .then((r) => setRows(r.data.results || [])).catch(() => setRows([]));
  }, [revision]);
  if (!rows.length) return null;
  return (
    <section className="card">
      <div className="bills-head"><h3>{t("order.waiting")}</h3></div>
      <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>{t("order.waitingHint")}</p>
      {rows.slice(0, all ? undefined : 5).map((r) => (
        <div className="bills-row" key={r.id}>
          <div>
            <button type="button" className="ghost bills-link" onClick={() => onOpenReceipt(r.id)}>{t("order.sale", { n: r.order_number })}</button>
            <span className="muted">{[r.client_name || r.buyer_name, formatDate(r.created_at)].filter(Boolean).join(" · ")}</span>
          </div>
          <span className={`badge ${Number(r.amount_paid) > 0 ? "amber" : "red"}`}>{t(Number(r.amount_paid) > 0 ? "bills.state.PART" : "bills.state.UNPAID")}</span>
          <strong className="bills-sum">{som(r.debt)}</strong>
          {!readOnly && <button type="button" className="secondary row-btn" onClick={() => setPaying(r)}>{t("order.confirmShort")}</button>}
        </div>
      ))}
      {!all && rows.length > 5 && <button type="button" className="ghost fin-more" onClick={() => setAll(true)}>{t("bills.showAll", { n: rows.length })}</button>}
      <div className="crow mat-result"><strong>{t("order.total")}</strong><strong>{som(rows.reduce((s, r) => s + Number(r.debt), 0))}</strong></div>
      {paying && <PaymentOrderModal receipt={paying} onClose={() => setPaying(null)} onDone={() => { setPaying(null); onChanged(); }} />}
    </section>
  );
}
