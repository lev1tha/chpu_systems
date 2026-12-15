import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useDialog } from "../../hooks/useDialog.js";
import amountInWords from "../../utils/amountInWords.js";
import { formatDate, formatNumber } from "../../utils/format.js";
import Field from "../Field.jsx";
import Icon from "../Icon.jsx";
import Modal from "../Modal.jsx";
import PrintHost from "../PrintHost.jsx";
import { useUI } from "../UIProvider.jsx";
import { Segmented, som, today } from "../finance/common.jsx";

// Счёт на оплату поставщику: заказали, товара ещё нет. Склад он не двигает —
// материал встаёт по «Принять на склад».

const state = (i) => (Number(i.left) <= 0 ? "PAID" : Number(i.paid) > 0 ? "PART" : "UNPAID");

export function PayState({ value }) {
  const { t } = useTranslation();
  return <span className={`badge ${value === "PAID" ? "ok" : value === "PART" ? "amber" : "red"}`}>{t(`bills.state.${value}`)}</span>;
}

function useUnit() {
  const { t } = useTranslation();
  return (ln) => (ln.unit === "SHEET" ? t("supplies.unitSheets") : ln.unit === "M" ? t("supplies.unitM") : ln.unit ? t(`unit.${ln.unit}`) : "");
}

/** Оплатить счёт: сумма уже стоит, выбрать осталось счёт. `bill` — {id, label, supplier, left}. */
export function PayInvoiceModal({ bill, onClose, onPaid }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [amount, setAmount] = useState(String(Number(bill.left)));
  const [account, setAccount] = useState("CASH");
  const [day, setDay] = useState(today());
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function pay() {
    if (!(Number(amount) > 0)) return setErr(t("fin3.needAmount"));
    setBusy(true);
    try {
      await api.post(`/warehouse/purchase-invoices/${bill.id}/pay/`, { amount, account, paid_on: day });
      toast(t("bills.paidToast"));
      onPaid();
      onClose();
    } catch (e) {
      setErr(apiError(e, t("common.error")));
    } finally {
      setBusy(false);
    }
    return undefined;
  }
  return (
    <Modal title={t("bills.payTitle", { n: bill.label })} onClose={onClose}
      footer={<button className="op-save" disabled={busy} onClick={pay}>{t("bills.pay")}</button>}>
      <div className="op-quick">
        <p className="muted" style={{ margin: "0 0 12px" }}>{bill.supplier}</p>
        <Field label={t("fin3.howMuch")} error={err}>
          <input className="op-sum" autoFocus type="number" inputMode="decimal" step="any" min="0" value={amount}
            onChange={(e) => { setAmount(e.target.value); setErr(""); }} />
        </Field>
        <div className="op-line">
          <Segmented label={t("fin3.whereFromAcc")} value={account} onChange={setAccount}
            options={[{ key: "CASH", label: t("fin3.cashShort") }, { key: "BANK", label: t("fin3.bankShort") }]} />
          <input type="date" aria-label={t("cash.date")} style={{ width: 160 }} value={day} max={today()} onChange={(e) => setDay(e.target.value)} />
        </div>
      </div>
    </Modal>
  );
}

/** Печать для поставщика: позиции и суммы. Долей, инвесторов и карго сервер
 *  в `lines` не отдаёт — на листе им взяться неоткуда. */
export function PrintInvoice({ invoice, onClose }) {
  const { t, i18n } = useTranslation();
  const unit = useUnit();
  const { dialogProps, titleId } = useDialog({ onClose, guardInput: false });
  const money = (n) => formatNumber(n, { min: 2, max: 2 });
  const foreign = invoice.currency !== "KGS";
  const cur = foreign ? invoice.currency : t("print.currency");
  const total = foreign ? invoice.total_fc : invoice.total;
  return (
    <PrintHost>
      <div className="modal wide print-modal" {...dialogProps}>
        <div className="modal-head no-print">
          <h2 id={titleId}>{t("bills.doc")}</h2>
          <button className="ghost" onClick={onClose} aria-label={t("common.close")}><Icon name="x" size={18} /></button>
        </div>
        <div className="print-sheet">
          <h2 className="doc-title">{t("print.docHead", { title: t("bills.doc"), number: invoice.number || invoice.id, date: formatDate(invoice.issued_on) })}</h2>
          <p className="doc-line">
            <b>{t("print.supplier")}:</b> {[invoice.supplier_name, invoice.supplier_inn && `${t("print.inn")} ${invoice.supplier_inn}`,
              invoice.supplier_phone && `${t("print.tel")} ${invoice.supplier_phone}`].filter(Boolean).join(", ")}
          </p>
          <table className="doc-table">
            <thead>
              <tr>
                <th style={{ width: "6%" }}>№</th><th>{t("print.colName")}</th><th style={{ width: "12%" }}>{t("print.colQty")}</th>
                <th style={{ width: "12%" }}>{t("print.colUnit")}</th><th style={{ width: "16%" }}>{t("bills.price")}</th>
                <th style={{ width: "18%" }}>{t("print.colSum")}, {cur}</th>
              </tr>
            </thead>
            <tbody>
              {invoice.lines.map((ln, i) => (
                <tr key={i}>
                  <td className="c">{i + 1}</td>
                  <td>{ln.name}{ln.unit === "SHEET" && ln.width ? `, ${formatNumber(ln.width, { max: 3 })} × ${formatNumber(ln.height, { max: 3 })} ${t("supplies.unitM")}` : ""}</td>
                  <td className="r">{formatNumber(ln.quantity, { max: 3 })}</td>
                  <td className="c">{unit(ln)}</td>
                  <td className="r">{Number(ln.quantity) > 0 ? money(Number(ln.sum) / Number(ln.quantity)) : "—"}</td>
                  <td className="r">{money(ln.sum)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="doc-total"><span>{t("bills.toPay")}</span><strong>{money(total)} {cur}</strong></div>
          {!foreign && <p className="doc-line"><b>{t("print.inWords")}:</b> {amountInWords(Number(total), i18n.resolvedLanguage)}</p>}
        </div>
        <div className="row no-print" style={{ marginTop: 16 }}>
          <button className="secondary" onClick={onClose}>{t("common.close")}</button>
          <button onClick={() => window.print()}><Icon name="printer" size={16} /> {t("print.print")}</button>
        </div>
      </div>
    </PrintHost>
  );
}

/** Счета, по которым ждём товар. `onReceive(invoice)` открывает окно прихода. */
export default function InvoicesPanel({ isAdmin, reloadKey, onNew, onNoInvoice, onEdit, onReceive, onChanged, onOpenSupply }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const unit = useUnit();
  const [rows, setRows] = useState(null);
  const [paying, setPaying] = useState(null);
  const [printing, setPrinting] = useState(null);
  const [done, setDone] = useState([]);
  const load = () => Promise.all([api.get("/warehouse/purchase-invoices/"), api.get("/warehouse/purchase-invoices/", { params: { received: 1 } })])
    .then(([a, b]) => { setRows(a.data); setDone(b.data); }).catch((e) => toast(apiError(e, t("common.error")), "error"));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [reloadKey]);

  async function receive(inv) {
    if (isAdmin) return onReceive(inv);
    // Складовщик принимает как в счёте; разошлось — правит администратор.
    if (!(await confirm(t("bills.receiveConfirm", { n: inv.label })))) return undefined;
    try {
      await api.post(`/warehouse/purchase-invoices/${inv.id}/receive/`, {});
      toast(t("supplies.posted"));
      load();
      onChanged();
    } catch (e) { toast(apiError(e, t("common.error")), "error"); }
    return undefined;
  }
  async function remove(inv) {
    const text = [t("bills.deleteConfirm", { n: inv.label }), Number(inv.paid) > 0 ? t("bills.deletePaid", { sum: som(inv.paid) }) : ""].filter(Boolean).join(" ");
    if (!(await confirm(text))) return;
    try {
      await api.delete(`/warehouse/purchase-invoices/${inv.id}/`);
      toast(t("bills.deleted"));
      load();
    } catch (e) { toast(apiError(e, t("common.error")), "error"); }
  }

  if (!rows) return <p className="muted">{t("common.loading")}</p>;
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <h3 style={{ margin: 0 }}>{t("stock3.waiting")}</h3>
        <span className="row" style={{ margin: 0, gap: 8 }}>
          <button type="button" className={isAdmin ? "secondary" : ""} onClick={onNoInvoice}>{t("supplies.newNoInvoice")}</button>
          {isAdmin && <button type="button" onClick={onNew}>+ {t("bills.doc")}</button>}
        </span>
      </div>
      {!rows.length && <p className="muted" style={{ margin: "10px 0 0" }}>{t("bills.empty")}</p>}
      <div className="bill-list">
        {rows.map((inv) => (
          <article className="card bill" key={inv.id}>
            <div className="bill-main">
              <strong>{t("bills.n", { n: inv.label })}</strong> <span className="muted">· {inv.supplier_name} · {formatDate(inv.issued_on)}</span>
              <p>{inv.lines.map((ln) => `${ln.name} — ${formatNumber(ln.quantity, { max: 3 })} ${unit(ln)}`).join(", ")}</p>
            </div>
            {isAdmin && (
              <div className="bill-sum">
                <strong>{som(inv.total)}</strong>
                <PayState value={state(inv)} />
                {state(inv) === "PART" && <span className="muted">{t("bills.leftN", { sum: som(inv.left) })}</span>}
              </div>
            )}
            <div className="bill-actions">
              <button type="button" onClick={() => receive(inv)}>{t("bills.receive")}</button>
              {isAdmin && Number(inv.left) > 0 && (
                <button type="button" className="secondary" onClick={() => setPaying({ id: inv.id, label: inv.label, supplier: inv.supplier_name, left: inv.left })}>{t("bills.pay")}</button>
              )}
              {isAdmin && (
                <>
                  <button type="button" className="ghost" onClick={() => setPrinting(inv)}>{t("bills.print")}</button>
                  <button type="button" className="ghost" onClick={() => onEdit(inv)}>{t("common.edit")}</button>
                  <button type="button" className="ghost row-danger" onClick={() => remove(inv)}>{t("common.delete")}</button>
                </>
              )}
            </div>
          </article>
        ))}
      </div>
      {done.length > 0 && (
        <details className="rc-more">
          <summary>{t("bills.history", { n: done.length })}</summary>
          {done.map((inv) => (
            <div className="bills-row" key={inv.id}>
              <div>
                <button type="button" className="ghost bills-link" onClick={() => onOpenSupply?.(inv.supply)}>{t("bills.n", { n: inv.label })}</button>
                <span className="muted">{inv.supplier_name} · {formatDate(inv.issued_on)} · {inv.lines.map((ln) => `${ln.name} — ${formatNumber(ln.quantity, { max: 3 })} ${unit(ln)}`).join(", ")}</span>
              </div>
              <span className="badge ok">{t("bills.inStock", { date: formatDate(inv.received_on) })}</span>
              {isAdmin && <strong className="bills-sum">{som(inv.total)}</strong>}
              {isAdmin && <button type="button" className="ghost row-btn" onClick={() => setPrinting(inv)}>{t("bills.print")}</button>}
            </div>
          ))}
        </details>
      )}
      {paying && <PayInvoiceModal bill={paying} onClose={() => setPaying(null)} onPaid={load} />}
      {printing && <PrintInvoice invoice={printing} onClose={() => setPrinting(null)} />}
    </>
  );
}
