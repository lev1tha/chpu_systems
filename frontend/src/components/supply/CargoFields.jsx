import { useState } from "react";
import { useTranslation } from "react-i18next";

import Field from "../Field.jsx";
import RefSelect from "../RefSelect.jsx";

export const emptyCargo = (basis = "") => ({ amount: "", supplier: "", pay: "", basis, currency: "KGS", rate: "", received_on: "", note: "" });

/** Поля карго → тело запроса. `pay`: пусто — в долг перевозчику. */
export const cargoPayload = (c) => ({
  amount: c.amount, supplier: c.supplier || null, basis: c.basis,
  currency: c.currency, ...(c.currency !== "KGS" ? { rate: c.rate } : {}),
  ...(c.pay ? { paid_account: c.pay } : {}), ...(c.received_on ? { received_on: c.received_on } : {}), note: c.note,
});

// Сумма, перевозчик, оплата, как делить. Одни поля и в новой накладной, и в
// «добавить карго позже».
export default function CargoFields({ value, onChange, suppliers, onSuppliers, withDate, minDate, error }) {
  const { t } = useTranslation();
  const [more, setMore] = useState(value.currency !== "KGS" || !!value.basis);
  const set = (patch) => onChange({ ...value, ...patch });
  return (
    <div className="op-grid three">
      <Field label={t("cargo.amount", { cur: value.currency === "KGS" ? "сом" : value.currency })} error={error}>
        <input type="number" inputMode="decimal" step="any" min="0" value={value.amount} placeholder="0" onChange={(e) => set({ amount: e.target.value })} />
      </Field>
      <div className="field">
        <label>{t("cargo.carrier")}</label>
        <RefSelect value={value.supplier} options={suppliers} endpoint="/warehouse/suppliers/" onCreated={onSuppliers}
          onChange={(v) => set({ supplier: v ? Number(v) : "" })} />
      </div>
      <Field label={t("cargo.payment")}>
        <select value={value.pay} onChange={(e) => set({ pay: e.target.value })}>
          <option value="">{t("cargo.onCredit")}</option>
          <option value="CASH">{t("suppliersDebt.cash")}</option>
          <option value="BANK">{t("suppliersDebt.bank")}</option>
        </select>
      </Field>
      {more && (
        <>
          <Field label={t("cargo.basis")}>
            <select value={value.basis} onChange={(e) => set({ basis: e.target.value })}>
              <option value="">{t("cargo.basisDefault")}</option>
              {["SUM", "AREA", "QTY"].map((b) => <option key={b} value={b}>{t(`cargo.basis_${b}`)}</option>)}
            </select>
          </Field>
          <Field label={t("supplies.currency")}>
            <select value={value.currency} onChange={(e) => set({ currency: e.target.value })}>
              {["KGS", "USD", "EUR", "RUB", "CNY", "KZT"].map((c) => <option key={c} value={c}>{c === "KGS" ? t("supplies.currencySom") : c}</option>)}
            </select>
          </Field>
          {value.currency !== "KGS" && (
            <Field label={t("supplies.rate", { cur: value.currency })}>
              <input type="number" inputMode="decimal" step="any" value={value.rate} onChange={(e) => set({ rate: e.target.value })} />
            </Field>
          )}
        </>
      )}
      {withDate && (
        <Field label={t("cargo.date")}>
          <input type="date" value={value.received_on} min={minDate} onChange={(e) => set({ received_on: e.target.value })} />
        </Field>
      )}
      {!more && <button type="button" className="ghost fin-more full" onClick={() => setMore(true)}>{t("cargo.cargoMore")}</button>}
    </div>
  );
}
