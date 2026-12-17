import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import DataTable from "../../components/DataTable.jsx";
import Icon from "../../components/Icon.jsx";
import LotCorrectionModal from "../../components/LotCorrectionModal.jsx";
import Modal from "../../components/Modal.jsx";
import PaySupplierModal from "../../components/PaySupplierModal.jsx";
import PrintSupply from "../../components/PrintSupply.jsx";
import SuppliersPanel from "../../components/SuppliersPanel.jsx";
import SupplyReturnModal from "../../components/SupplyReturnModal.jsx";
import InvoicesPanel, { PayState } from "../../components/supply/Invoices.jsx";
import PriceModal from "../../components/supply/PriceModal.jsx";
import ReceiveFlow from "../../components/supply/ReceiveFlow.jsx";
import SupplyMoney, { SupplyHead, SupplyLines } from "../../components/supply/SupplyMoney.jsx";
import { useUI } from "../../components/UIProvider.jsx";
import { downloadFile } from "../../utils/download.js";
import { formatDate, formatMoney, formatNumber } from "../../utils/format.js";

const som = (n) => formatMoney(n);

// Вкладки «Склада»: `view` "docs" — заявки и приходы, "suppliers" — поставщики.
// Сам ввод прихода — `components/supply/SupplyForm.jsx`.
export default function Supplies({ view = "docs", onChanged }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const { isAdmin, seesMoney } = useAuth();
  const [params] = useSearchParams();
  // «?supplier=3» — карточка поставщика из детализации «Финансов».
  const supplierId = params.get("supplier");
  const [rows, setRows] = useState([]);
  const [invoicesKey, setInvoicesKey] = useState(0);
  const [open, setOpen] = useState(null);   // просмотр накладной
  const [receiving, setReceiving] = useState(null); // окно прихода или заявки
  const [pricing, setPricing] = useState(null);     // приход, которому вписывают цены
  // Строка накладной, в которой правят опечатку («Исправить приход»).
  const [fixing, setFixing] = useState(null);
  // Перенос даты накладной. Механика на сервере была с 18.08 (партии и журнал
  // едут за датой), но добраться до неё можно было только запросом в API:
  // в окне документа дата стояла текстом. Поставка, внесённая не тем днём, —
  // случай частый, а «отмените и заведите заново» стоит дороже.
  const [movingDate, setMovingDate] = useState("");
  const [movingBusy, setMovingBusy] = useState(false);
  const [printing, setPrinting] = useState(null); // печатная форма накладной
  // Оплата поставщику по накладной и возврат товара поставщику (карточка).
  const [paying, setPaying] = useState(null);
  const [returning, setReturning] = useState(null);

  function load() {
    api.get("/warehouse/supplies/", { params: { page_size: 100 } })
      .then((r) => setRows(r.data.results || r.data))
      .catch(() => toast(t("common.error"), "error"));
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (view === "docs") load(); }, []);
  const changed = () => { load(); onChanged?.(); };

  async function moveDate() {
    if (!open || !movingDate || movingDate === open.received_on) return;
    setMovingBusy(true);
    try {
      const { data } = await api.patch(`/warehouse/supplies/${open.id}/`, { received_on: movingDate });
      setOpen(data);
      setMovingDate("");
      toast(t("supplies.dateMoved"));
      load();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setMovingBusy(false);
    }
  }

  async function cancelSupply(row) {
    const text = [t("supplies.cancelConfirm", { n: row.number || `#${row.id}` }),
      row.cargos?.length ? t("supplies.cancelWithCargo", { sum: som(row.cargo_total) }) : ""].filter(Boolean).join(" ");
    if (!(await confirm(text))) return;
    try {
      await api.delete(`/warehouse/supplies/${row.id}/`);
      setOpen(null);
      load();
      toast(t("supplies.cancelled"));
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    }
  }

  async function deletePayment(p) {
    if (!(await confirm(t("supplies.deletePaymentConfirm", { sum: som(p.amount), date: formatDate(p.paid_on) })))) return;
    try {
      await api.delete(`/warehouse/supplier-payments/${p.id}/`);
      const { data } = await api.get(`/warehouse/supplies/${open.id}/`);
      setOpen(data);
      load();
      toast(t("supplies.paymentDeleted"));
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    }
  }

  const payCount = open ? (open.payments || []).length + (Number(open.paid_amount) > 0 ? 1 : 0) : 0;
  const state = (r) => (Number(r.debt) <= 0 ? "PAID" : Number(r.paid_total) > 0 ? "PART" : "UNPAID");
  const columns = [
    {
      key: "number",
      label: t("supplies.docTitle"),
      render: (r) => (
        <>
          <button type="button" className="ghost mat-open" onClick={(e) => { e.stopPropagation(); setOpen(r); }}>{r.number || `#${r.id}`}</button>
          {r.is_opening ? <span className="badge" style={{ marginLeft: 6 }}>{t("supplies.openingBadge")}</span> : null}
          {r.possible_duplicate_of ? (
            <span className="badge warn" style={{ marginLeft: 6 }} title={t("supplies.dupeHint", { n: r.possible_duplicate_of })}>{t("supplies.dupeBadge")}</span>
          ) : null}
          {/* Сошлось с бумагой — молчим; разошлось — видно в списке. */}
          {isAdmin && r.stated_total != null && Number(r.discrepancy) !== 0 ? (
            <span className="badge red" style={{ marginLeft: 6 }}>{t("supplies.diff")} {Number(r.discrepancy) > 0 ? "+" : ""}{formatNumber(r.discrepancy, { max: 2 })}</span>
          ) : null}
          {isAdmin && !r.price_known ? <span className="badge red" style={{ marginLeft: 6 }}>{t("stock4.priceUnknown")}</span> : null}
          {isAdmin && !r.funds_known && !r.is_opening ? <span className="badge red" style={{ marginLeft: 6 }}>{t("stock3.whoseUnknown")}</span> : null}
          <div className="muted" style={{ fontSize: 12 }}>{[r.supplier_name, formatDate(r.received_on)].filter(Boolean).join(" · ")}</div>
        </>
      ),
    },
    { key: "lines", label: t("checkout.material"), render: (r) => <span className="sup-what">{r.lines.map((l) => l.material_name).join(", ") || "—"}</span> },
    ...(isAdmin
      ? [
          { key: "total_cost", label: t("supplies.sumShort"), render: (r) => <strong style={{ whiteSpace: "nowrap" }}>{som(r.total_cost)}</strong> },
          {
            key: "debt",
            label: t("stock3.payment"),
            render: (r) => (r.is_opening ? <span className="muted">—</span> : Number(r.overpaid) > 0 ? (
              <span className="badge ok" title={t("supplies.creditHint")}>{t("supplies.credit", { sum: som(r.overpaid) })}</span>
            ) : <PayState value={state(r)} />),
          },
        ]
      : []),
  ];

  return (
    <>
      {view === "docs" && (
        <>
          <InvoicesPanel isAdmin={isAdmin} reloadKey={invoicesKey} onNew={() => setReceiving({ mode: "invoice" })}
            onEdit={(invoice) => setReceiving({ mode: "invoice", invoice })} onReceive={(invoice) => setReceiving({ invoice })}
            onNoInvoice={() => setReceiving({})} onOpenSupply={(id) => api.get(`/warehouse/supplies/${id}/`).then((r) => setOpen(r.data)).catch(() => {})} />
          <div className="sup-sec-head" style={{ margin: "26px 0 8px" }}>
            <h3 style={{ margin: 0 }}>{t("stock3.inStock")}</h3>
            {/* Все приходы файлом, не только 100 на экране (XL-06). */}
            <button type="button" className="ghost" onClick={() => downloadFile("/warehouse/supplies/", { export: "csv" }, "nakladnye.csv")}>{t("stock2.toExcel")}</button>
          </div>
          <DataTable columns={columns} rows={rows} onRowClick={setOpen} rowClass={(r) => (r.possible_duplicate_of ? "warn" : "")} />
        </>
      )}

      {view === "suppliers" && seesMoney && (
        <SuppliersPanel
          canWrite={isAdmin}
          openId={supplierId}
          onOpenSupply={(id) => {
            api.get(`/warehouse/supplies/${id}/`).then((r) => setOpen(r.data)).catch(() => {});
          }}
          onChanged={load}
        />
      )}

      {/* --- Просмотр накладной --- */}
      {open && (
        <Modal
          wide="mid"
          title={`${t("supplies.docTitle")} ${open.number || `#${open.id}`}`}
          onClose={() => setOpen(null)}
          footer={
            <>
              {isAdmin && !open.price_known && <button onClick={() => setPricing(open)}>{t("stock4.setPrice")}</button>}
              {isAdmin && !open.is_opening && open.price_known && Number(open.debt) > 0 && (
                <button onClick={() => setPaying(open)}>{t("supplies.payBtn")}</button>
              )}
              <button className="secondary" onClick={() => setPrinting(open)}>
                <Icon name="printer" size={16} /> {t("print.print")}
              </button>
              {isAdmin && !open.is_opening && open.price_known && (
                <button className="secondary" onClick={() => setReturning(open)}>{t("supplies.returnBtn")}</button>
              )}
              {isAdmin && (
                <button className="ghost row-danger" onClick={() => cancelSupply(open)}>
                  <Icon name="trash" size={16} /> {t("supplies.cancel")}
                </button>
              )}
            </>
          }
        >
          {isAdmin && !open.price_known && <p className="callout" style={{ margin: "0 0 12px" }}>{t("stock4.priceGuess")}</p>}
          {isAdmin ? <SupplyHead supply={open} /> : <p className="muted" style={{ margin: 0 }}>{[open.supplier_name, formatDate(open.received_on)].filter(Boolean).join(" · ")}</p>}
          <SupplyLines supply={open} money={isAdmin} onFix={isAdmin ? setFixing : undefined} />
          {isAdmin && !open.is_opening && (
            <SupplyMoney supply={open} readOnly={false} onChanged={(s) => { setOpen(s); changed(); }} />
          )}
          {isAdmin && !open.is_opening && (
            <details className="rc-more">
              <summary>{t("supplies.paymentsTitle")}{payCount ? ` · ${payCount}` : ""}</summary>
              {Number(open.paid_amount) > 0 && (
                <div className="crow">
                  <span className="k">{t("supplies.legacyPaid")}</span>
                  <span>
                    {som(open.paid_amount)}{open.paid_account ? ` · ${t(`suppliersDebt.${open.paid_account === "CASH" ? "cash" : "bank"}`)}` : ""}
                    {/* Оплата при приёмке — в сомах; в валюте накладной это
                        столько по её курсу (RU-N16). */}
                    {open.currency !== "KGS" && Number(open.rate) > 0
                      ? ` · ≈ ${formatNumber(Number(open.paid_amount) / Number(open.rate), { max: 2 })} ${open.currency} ${t("supplies.atRate", { rate: formatNumber(open.rate, { max: 4 }) })}`
                      : ""}
                  </span>
                </div>
              )}
              {(open.payments || []).map((p) => (
                <div key={p.id} className="crow">
                  <span className="k">
                    {formatDate(p.paid_on)} · {p.kind_label}
                    {p.note ? ` · ${p.note}` : ""}
                  </span>
                  <span>
                    {som(p.amount)}
                    {p.account ? ` · ${t(`suppliersDebt.${p.account === "CASH" ? "cash" : "bank"}`)}` : ""}
                    {p.amount_fc != null ? ` · ${formatNumber(p.amount_fc, { max: 2 })} ${p.currency} ${t("supplies.atRate", { rate: formatNumber(p.rate, { max: 4 }) })}` : ""}
                    {Number(p.fx_diff) !== 0 ? ` · ${t("supplies.fxDiff")} ${Number(p.fx_diff) > 0 ? "+" : ""}${formatNumber(p.fx_diff, { max: 2 })}` : ""}
                    {" "}
                    <button className="ghost row-danger" aria-label={t("common.delete")} onClick={() => deletePayment(p)}>
                      <Icon name="trash" size={14} />
                    </button>
                  </span>
                </div>
              ))}
              {!Number(open.paid_amount) && !(open.payments || []).length && (
                <p className="muted" style={{ fontSize: 13, margin: "4px 0" }}>{t("supplies.noPayments")}</p>
              )}
              {(open.returns || []).length > 0 && (
                <>
                  <h3 style={{ margin: "16px 0 6px" }}>{t("supplies.returnsTitle")}</h3>
                  {open.returns.map((r) => (
                    <div key={r.id} className="crow">
                      <span className="k">{formatDate(r.returned_on)} · {r.lines.map((l) => l.label).join("; ")}</span>
                      <span>
                        −{som(r.amount)}
                        {Number(r.refund) > 0 ? ` · ${t("supplies.refunded", { sum: som(r.refund) })}` : ` · ${t("supplies.kept")}`}
                      </span>
                    </div>
                  ))}
                </>
              )}
            </details>
          )}
          {isAdmin && (
            <details className="rc-more">
              <summary>{t("stock3.details")}</summary>
          <div className="crow">
            <span className="k">{t("supplies.date")}</span>
            {isAdmin ? (
              <span className="row" style={{ gap: 6, margin: 0, alignItems: "center" }}>
                <input
                  type="date"
                  value={movingDate || open.received_on}
                  onChange={(e) => setMovingDate(e.target.value)}
                  style={{ width: 150 }}
                />
                {movingDate && movingDate !== open.received_on && (
                  <button className="secondary row-btn" onClick={moveDate} disabled={movingBusy}>
                    {t("supplies.moveDate")}
                  </button>
                )}
              </span>
            ) : (
              <span>{formatDate(open.received_on)}</span>
            )}
          </div>
          <div className="crow"><span className="k">{t("supplies.supplier")}</span><span>{open.supplier_name || "—"}</span></div>
          {open.is_opening && (
            <p className="callout" style={{ margin: "8px 0" }}>{t("supplies.openingNote")}</p>
          )}
          {isAdmin && (
            <>
              <div className="crow"><span className="k">{t("supplies.total")}</span><strong>{som(open.total_cost)}</strong></div>
              {open.currency !== "KGS" && (
                <div className="crow">
                  <span className="k">{t("supplies.inCurrency", { cur: open.currency })}</span>
                  <span>{formatNumber(open.total_foreign, { max: 2 })} {open.currency} · {t("supplies.atRate", { rate: formatNumber(open.rate, { max: 4 }) })}</span>
                </div>
              )}
              {open.stated_total != null && (
                <div className="crow">
                  <span className="k">{t("supplies.statedTotal")}</span>
                  <span>
                    {formatNumber(open.stated_total, { max: 2 })} {open.currency !== "KGS" ? open.currency : "сом"}{" "}
                    {Number(open.discrepancy) === 0 ? (
                      <span className="badge ok">{t("supplies.matches")}</span>
                    ) : (
                      <span style={{ color: "var(--danger-ink)" }}>
                        ({t("supplies.diff")} {Number(open.discrepancy) > 0 ? "+" : ""}{formatNumber(open.discrepancy, { max: 2 })})
                      </span>
                    )}
                  </span>
                </div>
              )}
              {/* Возврат строкой с минусом (RU-N23, D-171): сумма накладной —
                  как в бумаге, рядом — сколько уехало назад и сколько по ней
                  осталось. */}
              {Number(open.returned_after) > 0 && (
                <div className="crow">
                  <span className="k">{t("supplies.returnedAfter")}</span>
                  <span>
                    −{som(open.returned_after)} · {t("supplies.netTotal", { sum: som(Number(open.total_cost) - Number(open.returned_after)) })}
                  </span>
                </div>
              )}
              {!open.is_opening && (
                <>
                  {/* В валюте «оплачено» — две разные цифры (RU-N16): сколько
                      долга закрыто по курсу накладной и сколько денег ушло из
                      кассы по курсу дня оплаты. Одна строка «Оплачено» с
                      первой из них не сходилась с кассой. */}
                  {open.currency !== "KGS" ? (
                    <>
                      <div className="crow">
                        <span className="k">{t("supplies.debtClosed")}</span>
                        <span>
                          {som(open.paid_total)}
                          {open.paid_foreign != null ? ` · ${formatNumber(open.paid_foreign, { max: 2 })} ${open.currency}` : ""}
                        </span>
                      </div>
                      <div className="crow">
                        <span className="k">{t("supplies.paidMoney")}</span>
                        <span>{som(open.paid_cash)}</span>
                      </div>
                    </>
                  ) : (
                    <div className="crow"><span className="k">{t("supplies.paidTo")}</span><span>{som(open.paid_total)}</span></div>
                  )}
                  <div className="crow">
                    <span className="k">{t("supplies.debt")}</span>
                    <strong style={Number(open.debt) > 0 ? { color: "var(--danger-ink)" } : undefined}>
                      {som(open.debt)}
                      {open.debt_foreign != null && Number(open.debt) > 0 ? ` · ${formatNumber(open.debt_foreign, { max: 2 })} ${open.currency}` : ""}
                    </strong>
                  </div>
                  {Number(open.overpaid) > 0 && (
                    <div className="crow"><span className="k">{t("supplies.creditLabel")}</span><strong style={{ color: "var(--ok-ink)" }}>{som(open.overpaid)}</strong></div>
                  )}
                </>
              )}
            </>
          )}

              <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>{t("supplies.editHint")}</p>
            </details>
          )}
        </Modal>
      )}

      {paying && (
        <PaySupplierModal
          row={{
            kind: "SUPPLY", id: paying.id, label: `${t("supplies.docTitle")} ${paying.number || `#${paying.id}`}`,
            supplier: paying.supplier_name, debt: paying.debt, currency: paying.currency,
            debt_foreign: paying.debt_foreign, supply_rate: paying.rate,
          }}
          onClose={() => setPaying(null)}
          onPaid={() => {
            const id = paying.id;
            setPaying(null);
            api.get(`/warehouse/supplies/${id}/`).then((r) => setOpen(r.data)).catch(() => {});
            load();
          }}
        />
      )}

      {returning && (
        <SupplyReturnModal
          supply={returning}
          onClose={() => setReturning(null)}
          onDone={(data) => {
            setReturning(null);
            setOpen(data);
            load();
          }}
        />
      )}

      {fixing && open && (
        <LotCorrectionModal
          lot={{
            ...(fixing.roll ? { roll: fixing.roll } : { supply_line: fixing.id }),
            form: fixing.roll ? fixing.form : "QTY",
            width: fixing.width,
            height: fixing.height,
            length: fixing.length,
            sheet_count: fixing.sheet_count,
            quantity: fixing.quantity,
            cost: fixing.cost,
            unit: t(`unit.${fixing.unit_code}`),
            title: `${t("supplies.docTitle")} ${open.number || `#${open.id}`} · ${fixing.material_name}`,
          }}
          onClose={() => setFixing(null)}
          onDone={() => {
            api.get(`/warehouse/supplies/${open.id}/`).then((r) => setOpen(r.data)).catch(() => {});
            load();
          }}
        />
      )}

      {printing && <PrintSupply supply={printing} onClose={() => setPrinting(null)} />}

      {receiving && (
        <ReceiveFlow {...receiving} onClose={() => setReceiving(null)} onSaved={() => { setInvoicesKey((n) => n + 1); changed(); }} />
      )}
      {pricing && (
        <PriceModal supply={pricing} onClose={() => setPricing(null)}
          onSaved={(fresh) => { setPricing(null); setOpen(fresh); changed(); }} />
      )}
    </>
  );
}
