import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import { formatNumber } from "../../utils/format.js";
import { parseNumber } from "../../utils/pasteTable.js";
import Modal from "../Modal.jsx";
import { useUI } from "../UIProvider.jsx";
import SupplyForm from "./SupplyForm.jsx";

/** Товар по заявке принимает складовщик: количество уже стоит, привезли другое —
 *  он его исправляет (D-249). Денег здесь нет. */
function ReceiveOrder({ order, onClose, onSaved }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [counts, setCounts] = useState(() => order.lines.map((l) => String(Number(l.quantity) || 0)));
  const [busy, setBusy] = useState(false);
  const unit = (l) => (l.unit === "SHEET" ? t("supplies.unitSheets") : l.unit === "M" ? t("supplies.unitM") : l.unit ? t(`unit.${l.unit}`) : "");
  const values = counts.map((c) => (c.trim() === "" ? 0 : parseNumber(c)));
  const bad = values.some((v) => v == null || v < 0) || values.every((v) => !v);
  const less = order.lines.some((l, i) => values[i] != null && values[i] < Number(l.quantity));

  async function save() {
    setBusy(true);
    try {
      await api.post(`/warehouse/purchase-invoices/${order.id}/receive/`, { counts: values });
      toast(t("supplies.posted"));
      onSaved?.();
      onClose();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={t("bills.receiveTitle", { n: order.label })} onClose={onClose}
      footer={<button type="button" className="op-save" disabled={busy || bad} onClick={save}>{busy ? t("common.loading") : t("supplies.postPlain")}</button>}>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>{order.supplier_name} · {t("bills.receiveHint")}</p>
      {order.lines.map((l, i) => (
        <div className="count-row" key={i}>
          <div className="count-name"><strong>{l.name}</strong><span className="muted">{t("stock4.ordered", { n: formatNumber(l.quantity, { max: 3 }) })} {unit(l)}</span></div>
          <label className="stake-unit">
            <input type="text" inputMode="decimal" aria-label={`${t("supplies.howMany")}: ${l.name}`} value={counts[i]} placeholder="0"
              aria-invalid={values[i] == null || values[i] < 0 ? "true" : undefined}
              onFocus={(e) => e.target.select()} onChange={(e) => setCounts((c) => c.map((x, k) => (k === i ? e.target.value : x)))} />
            <span>{unit(l)}</span>
          </label>
        </div>
      ))}
      {less && !bad && <p className="muted" style={{ fontSize: 13, margin: "10px 0 0" }}>{t("stock4.lessHint")}</p>}
    </Modal>
  );
}

/** «Принять»: с материалом из карточки, по заявке или с пустого листа. Если этот
 *  товар ждут по заявке, окно само предлагает принять по ней. */
export default function ReceiveFlow({ mode = "supply", invoice = null, material = null, onClose, onSaved }) {
  const { isAdmin } = useAuth();
  const [order, setOrder] = useState(invoice);
  const [orders, setOrders] = useState([]);
  useEffect(() => {
    if (mode !== "supply" || invoice) return;
    api.get("/warehouse/purchase-invoices/")
      .then((r) => setOrders(r.data.filter((o) => !material || o.lines.some((l) => l.name === material.name)))).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (order && mode === "supply" && !isAdmin) return <ReceiveOrder order={order} onClose={onClose} onSaved={onSaved} />;
  return (
    <SupplyForm key={order?.id || "new"} mode={mode} invoice={order} material={material} orders={order ? [] : orders} onOrder={setOrder}
      onClose={onClose} onSaved={onSaved} />
  );
}
