import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { num, som } from "../components/finance/common.jsx";
import { Owners, SupplyView } from "../components/supply/SupplyMoney.jsx";
import { formatDate } from "../utils/format.js";

// Закупы глазами инвестора: что купили, за сколько и чьими деньгами.
export default function InvestorGoods() {
  const { t } = useTranslation();
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(null);
  useEffect(() => {
    api.get("/warehouse/supplies/", { params: { page_size: 200 } }).then((r) => setRows((r.data.results || r.data).filter((s) => !s.is_opening))).catch(() => setRows([]));
  }, []);
  const owners = (s) => {
    const people = {};
    (s.stakes || []).forEach((x) => { (people[x.name] ||= { name: x.name, is_owner: x.is_owner, amount: 0 }).amount += Number(x.amount); });
    return Object.values(people).map((p) => ({ ...p, percent: Number(s.landed_total) ? Math.round((p.amount * 1000) / Number(s.landed_total)) / 10 : 0 }));
  };
  return (
    <>
      <h1>{t("approve.goodsTitle")}</h1>
      <p className="muted">{t("approve.goodsHint")}</p>
      {rows === null && <p className="muted">{t("common.loading")}</p>}
      <div className="bill-list">
        {(rows || []).map((s) => (
          <article className="card bill" key={s.id}>
            <div className="bill-main">
              <button type="button" className="ghost mat-open" onClick={() => setOpen(s.id)}>{t("bills.supplyN", { n: s.number || `#${s.id}` })}</button>
              <span className="muted"> · {[s.supplier_name, formatDate(s.received_on)].filter(Boolean).join(" · ")}</span>
              <p>{s.lines.map((l) => `${l.material_name} — ${num(l.return_total ?? l.quantity)} ${l.return_unit || l.unit}`).join(", ")}</p>
              <p>{owners(s).length ? <Owners owners={owners(s)} /> : <span className="muted">{t(s.funds_known ? "cargo.onlyMineFull" : "stock3.whoseUnknown")}</span>}</p>
            </div>
            <div className="bill-sum"><strong>{som(s.landed_total)}</strong>{Number(s.cargo_total) > 0 && <span className="muted">{t("approve.withCargo", { sum: som(s.cargo_total) })}</span>}</div>
          </article>
        ))}
      </div>
      {open && <SupplyView id={open} readOnly onClose={() => setOpen(null)} />}
    </>
  );
}
