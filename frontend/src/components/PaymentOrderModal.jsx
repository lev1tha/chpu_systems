import { useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import Field from "./Field.jsx";
import { Segmented, som, today } from "./finance/common.jsx";
import Modal from "./Modal.jsx";
import { useUI } from "./UIProvider.jsx";

// Продажа по счёту: пока оплату не подтвердили, это долг клиента, а не выручка.
// Банк — скриншотом платёжного поручения, наличные — без него.
export default function PaymentOrderModal({ receipt, onClose, onDone }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [method, setMethod] = useState("DEMIRBANK");
  const [file, setFile] = useState(null);
  const [amount, setAmount] = useState(String(Number(receipt.debt)));
  const [day, setDay] = useState(today());
  const [err, setErr] = useState({});
  const [busy, setBusy] = useState(false);
  const cash = method === "CASH";
  async function save() {
    const bad = {};
    if (!cash && !file) bad.file = t("order.needFile");
    if (!(Number(amount) > 0)) bad.amount = t("fin3.needAmount");
    setErr(bad);
    if (Object.keys(bad).length) return;
    setBusy(true);
    try {
      let data;
      if (cash) ({ data } = await api.post(`/sales/receipts/${receipt.id}/pay/`, { amount, method, paid_on: day }));
      else {
        const form = new FormData();
        form.append("file", file);
        form.append("amount", amount);
        form.append("method", method);
        form.append("paid_on", day);
        ({ data } = await api.post(`/sales/receipts/${receipt.id}/payment-order/`, form, { headers: { "Content-Type": "multipart/form-data" } }));
      }
      toast(t(data.awaits_payment ? "order.partial" : "order.done"));
      onDone(data);
    } catch (e) {
      const d = e.response?.data;
      if (d?.file) setErr({ file: String([].concat(d.file).join(" ")) });
      else setErr({ amount: apiError(e, t("common.error")) });
    } finally { setBusy(false); }
  }
  return (
    <Modal title={t("order.title", { n: receipt.order_number })} onClose={onClose}
      footer={<button className="op-save" disabled={busy} onClick={save}>{t("order.confirm", { sum: som(amount || 0) })}</button>}>
      <div className="op-quick">
        <p className="muted" style={{ margin: "0 0 14px" }}>{[receipt.client_name || receipt.buyer_name, t("order.owed", { sum: som(receipt.debt) })].filter(Boolean).join(" · ")}</p>
        <div style={{ marginBottom: 16 }}>
          <Segmented label={t("checkout.paymentMethod")} value={method} onChange={(v) => { setMethod(v); setErr({}); }}
            options={[{ key: "DEMIRBANK", label: "DemirBank" }, { key: "MBANK", label: "MBank" }, { key: "CASH", label: t("fin3.cashShort") }]} />
        </div>
        {!cash && (
          <Field label={t("order.file")} error={err.file}>
            <input type="file" accept="image/*,application/pdf" onChange={(e) => { setFile(e.target.files?.[0] || null); setErr({}); }} />
          </Field>
        )}
        <div className="op-grid">
          <Field label={t("fin3.howMuch")} error={err.amount}>
            <input type="number" inputMode="decimal" step="any" min="0" value={amount} onChange={(e) => { setAmount(e.target.value); setErr({}); }} />
          </Field>
          <Field label={t("cash.date")}><input type="date" value={day} max={today()} onChange={(e) => setDay(e.target.value)} /></Field>
        </div>
      </div>
    </Modal>
  );
}

/** Открыть скриншот: файл отдаётся только вошедшим, поэтому не простой ссылкой. */
export async function openOrderFile(receiptId, orderId) {
  const tab = window.open("", "_blank");
  const { data } = await api.get(`/sales/receipts/${receiptId}/payment-order/${orderId}/`, { responseType: "blob" });
  const url = URL.createObjectURL(data);
  if (tab) tab.location = url; else window.location.assign(url);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
