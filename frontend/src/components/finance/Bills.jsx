import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { formatDate } from "../../utils/format.js";
import PaySupplierModal from "../PaySupplierModal.jsx";
import { PayInvoiceModal, PayState } from "../supply/Invoices.jsx";
import { Segmented, som } from "./common.jsx";

// «Счета поставщиков» на «Главном»: что оплачено, что нет, приехал ли товар.
// Неоплаченные — с любой датой, оплаченные — за выбранный период.
export default function Bills({ period, revision, readOnly, onChanged, onOpenSupply }) {
  const { t } = useTranslation();
  const [data, setData] = useState(null);
  const [view, setView] = useState("UNPAID");
  const [all, setAll] = useState(false);
  const [paying, setPaying] = useState(null);
  useEffect(() => {
    api.get("/finance/bills/", { params: period }).then((r) => setData(r.data)).catch(() => setData({ rows: [], left_total: 0 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period.date_from, period.date_to, revision]);
  if (!data) return null;
  const rows = data.rows.filter((r) => (view === "PAID") === (r.state === "PAID"));
  const name = (r) => t(r.kind === "INVOICE" ? "bills.n" : r.kind === "CARGO" ? "bills.cargoN" : "bills.supplyN", { n: r.label });
  return (
    <section className="card">
      <div className="bills-head">
        <h3>{t("bills.title")}</h3>
        <Segmented label={t("bills.title")} value={view} onChange={(v) => { setView(v); setAll(false); }}
          options={[{ key: "UNPAID", label: t("bills.unpaid") }, { key: "PAID", label: t("bills.paid") }]} />
      </div>
      {!rows.length && <p className="muted">{t(view === "PAID" ? "bills.nonePaid" : "bills.noneUnpaid")}</p>}
      {rows.slice(0, all ? undefined : 4).map((r) => (
        <div className="bills-row" key={`${r.kind}-${r.id}`}>
          <div>
            {r.kind === "INVOICE" ? <strong>{name(r)}</strong> : <button type="button" className="ghost bills-link" onClick={() => onOpenSupply(r.id)}>{name(r)}</button>}
            <span className="muted">{[r.supplier, formatDate(r.date), r.goods === "WAITING" ? t("bills.waiting") : r.kind === "SUPPLY" ? t("bills.received") : ""].filter(Boolean).join(" · ")}</span>
          </div>
          <PayState value={r.state} />
          <strong className="bills-sum">{som(view === "PAID" ? r.total : r.left)}</strong>
          {!readOnly && view === "UNPAID" && <button type="button" className="secondary row-btn" onClick={() => setPaying(r)}>{t("bills.pay")}</button>}
        </div>
      ))}
      {!all && rows.length > 4 && <button type="button" className="ghost fin-more" onClick={() => setAll(true)}>{t("bills.showAll", { n: rows.length })}</button>}
      {view === "UNPAID" && rows.length > 0 && (
        <div className="crow mat-result"><strong>{t("bills.leftTotal")}</strong><strong>{som(data.left_total)}</strong></div>
      )}
      {paying?.kind === "INVOICE" && <PayInvoiceModal bill={paying} onClose={() => setPaying(null)} onPaid={onChanged} />}
      {paying && paying.kind !== "INVOICE" && (
        <PaySupplierModal
          row={{ kind: "SUPPLY", id: paying.id, label: name(paying), supplier: paying.supplier, debt: paying.left,
            currency: paying.currency, debt_foreign: paying.debt_foreign, supply_rate: paying.rate }}
          onClose={() => setPaying(null)} onPaid={() => { setPaying(null); onChanged(); }} />
      )}
    </section>
  );
}
