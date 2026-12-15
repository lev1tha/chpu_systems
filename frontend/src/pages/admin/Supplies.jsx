import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import DataTable from "../../components/DataTable.jsx";
import Icon from "../../components/Icon.jsx";
import Modal from "../../components/Modal.jsx";
import PrintSupply from "../../components/PrintSupply.jsx";
import RefSelect from "../../components/RefSelect.jsx";
import { useUI } from "../../components/UIProvider.jsx";
import WasteModal from "../../components/WasteModal.jsx";
import LotCorrectionModal from "../../components/LotCorrectionModal.jsx";
import PaySupplierModal from "../../components/PaySupplierModal.jsx";
import SupplyReturnModal from "../../components/SupplyReturnModal.jsx";
import SuppliersPanel from "../../components/SuppliersPanel.jsx";
import { downloadFile } from "../../utils/download.js";
import { formatDate, formatMoney, formatNumber } from "../../utils/format.js";
import { looksLikeTable, money2, parseNumber, parseTable } from "../../utils/pasteTable.js";
import CargoFields, { cargoPayload, emptyCargo } from "../../components/supply/CargoFields.jsx";
import InvoicesPanel from "../../components/supply/Invoices.jsx";
import StakesEditor, { stakesPayload, stakesProblem } from "../../components/supply/StakesEditor.jsx";
import SupplyMoney from "../../components/supply/SupplyMoney.jsx";
import { Segmented } from "../../components/finance/common.jsx";
import Tabs from "../../components/Tabs.jsx";
import Field, { focusFirstInvalid } from "../../components/Field.jsx";

// Приходные накладные — поставка целиком, одним документом.
//
// Раньше приход вводился по одной позиции с кнопки на строке материала:
// поставка на восемь позиций — восемь отдельных операций, и сверить итог с
// бумажной накладной было нечем. Здесь строки вводятся сеткой, а сумма по
// бумаге стоит рядом с суммой системы: сошлось или нет, видно сразу.

const som = (n) => formatMoney(n);
const q2 = (n) => formatNumber(n, { max: 2 });
const today = () => new Date().toLocaleDateString("sv-SE");

const EMPTY_LINE = {
  material: "", form: "SHEET",
  width: "", height: "", length: "", sheet_count: "", quantity: "", cost: "", code: "",
};

/** Сколько единиц встанет на склад по строке — та же формула, что на сервере. */
function lineQuantity(line, material) {
  if (!material) return 0;
  const n = (v) => Number(v) || 0;
  if (!material.is_roll_material || line.form === "QTY") return n(line.quantity);
  if (line.form === "ROLL") return n(line.width) * n(line.length);
  return n(line.width) * n(line.height) * n(line.sheet_count);
}

export default function Supplies({ embedded = false }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const { isAdmin, seesMoney } = useAuth();
  const [params] = useSearchParams();
  // «?supplier=3» — карточка поставщика из детализации «Финансов».
  const supplierId = params.get("supplier");
  const [rows, setRows] = useState([]);
  // Второй раздел экрана — ОТХОД (брак): те же мерки, что у прихода, но в
  // минус. Стоит рядом с приёмкой, потому что брак видит тот, кто принимает
  // товар и стоит у станка, — складовщик.
  const [section, setSection] = useState(() => (supplierId ? "suppliers" : "invoices"));
  const [invoicesKey, setInvoicesKey] = useState(0);
  const [waste, setWaste] = useState([]);
  const [wasteOpen, setWasteOpen] = useState(false);
  const [suppliers, setSuppliers] = useState([]);
  const [materials, setMaterials] = useState([]);
  const [open, setOpen] = useState(null);   // просмотр накладной
  // Строка накладной, в которой правят опечатку («Исправить приход»).
  const [fixing, setFixing] = useState(null);
  // Перенос даты накладной. Механика на сервере была с 18.08 (партии и журнал
  // едут за датой), но добраться до неё можно было только запросом в API:
  // в окне документа дата стояла текстом. Поставка, внесённая не тем днём, —
  // случай частый, а «отмените и заведите заново» стоит дороже.
  const [movingDate, setMovingDate] = useState("");
  const [movingBusy, setMovingBusy] = useState(false);
  const [draft, setDraft] = useState(null); // новая накладная
  const [printing, setPrinting] = useState(null); // печатная форма накладной
  const [busy, setBusy] = useState(false);
  // Ошибки строк накладной подсвечиваются после первой попытки сохранить.
  const [showProblems, setShowProblems] = useState(false);
  // Оплата поставщику по накладной и возврат товара поставщику (карточка).
  const [paying, setPaying] = useState(null);
  const [returning, setReturning] = useState(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");

  function load() {
    api.get("/warehouse/supplies/", { params: { page_size: 100 } })
      .then((r) => setRows(r.data.results || r.data))
      .catch(() => toast(t("common.error"), "error"));
  }
  function loadSuppliers() {
    return api.get("/warehouse/suppliers/").then((r) => setSuppliers(r.data.results || r.data));
  }
  // Отходы — записи журнала «Списание»: отход и есть списание, только со
  // своей причиной и мерками ввода. Отдельного документа у него нет.
  function loadWaste() {
    api.get("/warehouse/inventory-logs/", { params: { type: "WRITE_OFF", page_size: 100 } })
      .then((r) => setWaste(r.data.results || r.data))
      .catch(() => {});
  }
  useEffect(() => {
    load();
    loadSuppliers();
    loadWaste();
    api
      .get("/warehouse/materials/", { params: { ordering: "name", page_size: 500 } })
      .then((r) => setMaterials(r.data.results));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const matById = useMemo(
    () => Object.fromEntries(materials.map((m) => [String(m.id), m])),
    [materials]
  );

  // --- новая накладная ----------------------------------------------------
  // mode: "supply" — приход, "invoice" — счёт на оплату (товара ещё нет).
  // `invoice` — счёт, который правят или по которому принимают товар.
  function openInvoice(inv, mode) {
    setShowProblems(false);
    setDraft({
      ...inv.form, mode, invoice: { id: inv.id, label: inv.label, paid: Number(inv.paid) },
      received_on: mode === "invoice" ? inv.issued_on : today(), pay: null, paid_amount: "", more: false,
    });
  }
  function startDraft(mode = "supply") {
    setShowProblems(false);
    setDraft({
      mode, invoice: null,
      number: "", supplier: "", received_on: today(), stated_total: "",
      // Счёт по умолчанию — наличные: сервер не принимает оплату без счёта
      // (она не попадала в кассу), а «забыл выбрать» хуже, чем лишний щелчок.
      paid_amount: "", paid_account: "CASH", note: "",
      currency: "KGS", rate: "", is_opening: false,
      cargo: null, stakes: null,
      // Не вписано — в долг поставщику. «FULL» — вся сумма, «PART» — часть.
      pay: null, more: false,
      lines: [{ ...EMPTY_LINE }],
    });
  }
  const foreign = !!draft && draft.currency !== "KGS";
  const setField = (k) => (v) => setDraft((d) => ({ ...d, [k]: v }));
  function setLine(i, patch) {
    setDraft((d) => ({
      ...d,
      lines: d.lines.map((l, idx) => (idx === i ? { ...l, ...patch } : l)),
    }));
  }
  function addLine() {
    setDraft((d) => ({ ...d, lines: [...d.lines, { ...EMPTY_LINE }] }));
  }
  function dropLine(i) {
    setDraft((d) => ({
      ...d,
      lines: d.lines.filter((_, idx) => idx !== i),
      // Свои доли привязаны к номеру строки: строка ушла — номера ниже сдвинулись.
      ...(d.stakes ? {
        stakes: {
          ...d.stakes,
          lines: Object.fromEntries(Object.entries(d.stakes.lines)
            .filter(([k]) => Number(k) !== i)
            .map(([k, v]) => [Number(k) > i ? String(Number(k) - 1) : k, v])),
        },
      } : {}),
    }));
  }
  // Материал сам подсказывает форму прихода: акрил листами, плёнка рулоном,
  // крепёж количеством. Складовщик её меняет только когда привезли иначе.
  // Ширина партии — из карточки: у листа размер листа, у рулона ширина рулона.
  // Раньше рулону ширину не подставляли, и складовщик набирал её руками при
  // каждой приёмке (1.5 при карточке 1.2 — и обрезок, площадь резки, надпись
  // в кассе считались по разным ширинам).
  const presetDims = (m, form) => ({
    width:
      form === "SHEET" && m?.sheet_width ? String(m.sheet_width)
      : form === "ROLL" && m?.roll_width ? String(m.roll_width)
      : "",
    height: form === "SHEET" && m?.sheet_height ? String(m.sheet_height) : "",
  });
  function pickMaterial(i, id) {
    const m = matById[String(id)];
    const form = !m ? "SHEET" : !m.is_roll_material ? "QTY" : m.intake_form || "SHEET";
    setLine(i, { material: id, form, ...presetDims(m, form) });
  }
  function pickForm(i, form) {
    const m = matById[String(draft.lines[i]?.material)];
    setLine(i, { form, ...presetDims(m, form) });
  }
  // Ширина, отличная от карточки, — законно (под одной карточкой лежат рулоны
  // разной ширины), но должна бросаться в глаза: чаще это опечатка.
  const widthDiffers = (l, m) =>
    l.form === "ROLL" && m?.roll_width && l.width !== "" && Number(l.width) !== Number(m.roll_width);

  // Строка «начата» — в ней что-то вписано; «полная» — есть материал и сумма
  // (сумма 0 допустима явно — подарок поставщика, но не пустое поле). Раньше
  // строка без суммы МОЛЧА выпадала из накладной: восемь позиций на бумаге,
  // у одной забыли сумму — «Оприходовать (7)», и позиция не приходила на
  // склад. Теперь недозаполненная строка держит кнопку закрытой и называет
  // себя.
  const started = (l) =>
    l.material || l.cost !== "" || l.width !== "" || l.height !== "" || l.length !== "" ||
    l.sheet_count !== "" || l.quantity !== "" || l.code !== "";
  const lineProblem = (l) => {
    if (!started(l)) return null;
    if (!l.material) return t("supplies.lineNeedsMaterial");
    if (!(lineQuantity(l, matById[String(l.material)]) > 0)) return t("supplies.lineNeedsQty");
    if (l.cost === "" || Number.isNaN(Number(l.cost)) || Number(l.cost) < 0) return t("supplies.lineNeedsCost");
    return null;
  };
  const problems = (draft?.lines || [])
    .map((l, i) => ({ i, text: lineProblem(l) }))
    .filter((x) => x.text);
  const filled = (draft?.lines || []).filter((l) => started(l) && !lineProblem(l));
  // «Карго» и «чьи деньги» — суммы в сомах; накладная в валюте приводится по
  // курсу. Карго делит сервер, здесь — прикидка тем же правилом «по сумме».
  const draftRate = foreign ? Number(draft?.rate) || 0 : 1;
  const draftTotal = filled.reduce((s, l) => s + Number(l.cost || 0), 0);
  const stated = draft?.stated_total === "" ? null : Number(draft?.stated_total);
  const diff = stated == null ? 0 : stated - draftTotal;

  const ratePositive = Number(draft?.rate) > 0;
  const cargoSom = draft?.cargo && !draft.is_opening
    ? (Number(draft.cargo.amount) || 0) * (draft.cargo.currency === "KGS" ? 1 : Number(draft.cargo.rate) || 0) : 0;
  const goodsSom = draftTotal * draftRate;
  // Построчно, как считает сервер: иначе «вся сумма» в валюте разойдётся на тыйын.
  const isInvoice = draft?.mode === "invoice";
  const prepaid = draft?.mode === "supply" && draft.invoice ? draft.invoice.paid : 0;
  const payFull = Math.max(0, filled.reduce((s, l) => s + money2(Number(l.cost) * draftRate), 0) - prepaid);
  const landedLines = filled.map((l) => ({
    key: String(draft.lines.indexOf(l)),
    label: matById[String(l.material)]?.name || "",
    cost: Number(l.cost) * draftRate * (goodsSom > 0 ? 1 + cargoSom / goodsSom : 1),
  }));

  async function save(force = false) {
    // Ошибки строк уже видны под полями; здесь — фокус на первое неверное.
    if (problems.length) {
      setShowProblems(true);
      return focusFirstInvalid();
    }
    if (!filled.length) {
      setShowProblems(true);
      toast(t("supplies.needLines"), "error");
      return;
    }
    if (isInvoice && !draft.supplier) {
      toast(t("bills.needSupplier"), "error");
      return;
    }
    if (foreign && !ratePositive) {
      setShowProblems(true);
      toast(t("supplies.rateNeeded", { cur: draft.currency }), "error");
      return;
    }
    if (cargoSom > 0 && draft.cargo.currency !== "KGS" && !(Number(draft.cargo.rate) > 0)) {
      toast(t("supplies.rateNeeded", { cur: draft.cargo.currency }), "error");
      return;
    }
    const stakesBad = draft.is_opening ? null : stakesProblem(draft.stakes, goodsSom + cargoSom, landedLines);
    if (stakesBad) {
      toast(t(stakesBad), "error");
      return;
    }
    let stakesList = [];
    setBusy(true);
    try {
      if (draft.stakes && !draft.is_opening) {
        const { data: people } = await api.get("/finance/participants/");
        const order = filled.map((l) => String(draft.lines.indexOf(l)));
        stakesList = stakesPayload(draft.stakes, people.find((p) => p.is_owner)?.id, (key) => ({ line_index: order.indexOf(key) }),
          goodsSom + cargoSom, landedLines);
      }
      const paid = draft.is_opening || !draft.pay ? 0 : draft.pay === "FULL" ? money2(payFull) : Number(draft.paid_amount) || 0;
      const payload = {
        number: draft.number,
        supplier: draft.supplier || null,
        received_on: draft.received_on,
        stated_total: draft.stated_total === "" ? null : Number(draft.stated_total),
        paid_amount: paid,
        // Счёт нужен только когда что-то заплатили; без суммы он ничего не значит.
        paid_account: paid > 0 ? draft.paid_account : "",
        note: draft.note,
        is_opening: !!draft.is_opening,
        currency: draft.currency,
        ...(foreign ? { rate: Number(draft.rate) } : {}),
        ...(force === true ? { force: true } : {}),
        ...(cargoSom > 0 ? { cargo: cargoPayload(draft.cargo) } : {}),
        ...(stakesList.length ? { stakes: stakesList } : {}),
        lines: filled.map((l) => ({
          material: Number(l.material),
          form: l.form,
          width: l.width === "" ? null : Number(l.width),
          height: l.height === "" ? null : Number(l.height),
          length: l.length === "" ? null : Number(l.length),
          sheet_count: l.sheet_count === "" ? null : Number(l.sheet_count),
          quantity: l.quantity === "" ? 0 : Number(l.quantity),
          // В валюте накладной сумму строки считает сервер: сом = валюта × курс.
          ...(foreign ? { cost_fc: Number(l.cost) } : { cost: Number(l.cost) }),
          code: l.code,
        })),
      };
      if (isInvoice) {
        const { paid_amount, paid_account, is_opening, received_on, stated_total, ...body } = payload;
        const form = { ...draft };
        ["mode", "invoice", "pay", "paid_amount"].forEach((k) => delete form[k]);
        const send = { body, form, issued_on: received_on, ...(paid > 0 ? { pay: { amount: paid, account: paid_account } } : {}) };
        await (draft.invoice ? api.put(`/warehouse/purchase-invoices/${draft.invoice.id}/`, send) : api.post("/warehouse/purchase-invoices/", send));
        setDraft(null);
        setInvoicesKey((n) => n + 1);
        toast(t("bills.saved"));
        return;
      }
      if (draft.invoice) payload.invoice = draft.invoice.id;
      const { data: posted } = await api.post("/warehouse/supplies/", payload);
      // Лист не того размера, что в карточке (F7), — сказать сразу, пока
      // пачка ещё у ворот: продаётся лист по площади из карточки.
      (posted?.warnings || []).forEach((w) => toast(w.message, "error"));
      setDraft(null);
      setInvoicesKey((n) => n + 1);
      load();
      toast(t("supplies.posted"));
    } catch (e) {
      const dup = e.response?.status === 409 && e.response?.data?.code === "duplicate_supply";
      if (dup) {
        // Похоже на двойной ввод той же бумажной накладной (20 листов вместо 10).
        // Решает человек: другая поставка — проводим с подтверждением.
        setBusy(false);
        if (await confirm(e.response.data.detail)) {
          return save(true);
        }
        return;
      }
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }

  // --- вставка блока из Excel: материал · количество · цена за единицу --------
  const findMaterial = (name) => {
    const q = String(name || "").trim().toLowerCase();
    if (!q) return null;
    const exact = materials.find((m) => m.name.trim().toLowerCase() === q);
    if (exact) return exact;
    const part = materials.filter((m) => m.name.toLowerCase().includes(q));
    return part.length === 1 ? part[0] : null;
  };
  function pasteLines(text) {
    const table = parseTable(text);
    const made = [];
    const unknown = [];
    let bad = 0;
    for (const cells of table) {
      const qty = parseNumber(cells[1]);
      const price = parseNumber(cells[2]);
      // Шапка таблицы («Материал · Кол-во · Цена») числом не читается — пропускаем.
      if (qty == null && price == null) {
        if (made.length || table.indexOf(cells) > 0) bad += 1;
        continue;
      }
      const m = findMaterial(cells[0]);
      if (!m) unknown.push(cells[0] || "—");
      const form = !m ? "SHEET" : !m.is_roll_material ? "QTY" : m.intake_form || "SHEET";
      const line = { ...EMPTY_LINE, material: m ? m.id : "", form, ...presetDims(m, form) };
      if (!m || !m.is_roll_material || form === "QTY") line.quantity = qty == null ? "" : String(qty);
      else if (form === "ROLL") line.length = qty == null ? "" : String(qty);
      else line.sheet_count = qty == null ? "" : String(qty);
      if (qty != null && price != null) line.cost = String(money2(qty * price));
      made.push(line);
    }
    if (!made.length) {
      toast(t("supplies.pasteNothing"), "error");
      return false;
    }
    setDraft((d) => {
      const empty = d.lines.every((l) => !started(l));
      return { ...d, lines: empty ? made : [...d.lines, ...made] };
    });
    toast(t("supplies.pasted", { n: made.length }));
    if (unknown.length) toast(t("supplies.pasteUnknown", { names: unknown.slice(0, 5).join(", ") }), "error");
    if (bad) toast(t("supplies.pasteSkipped", { n: bad }), "error");
    return true;
  }
  function onGridPaste(e) {
    const text = e.clipboardData?.getData("text/plain") || "";
    // Одно слово или число в одно поле вставляется как обычно; блок таблицы —
    // строками накладной.
    if (!looksLikeTable(text)) return;
    e.preventDefault();
    pasteLines(text);
  }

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

  const columns = [
    {
      key: "number",
      label: t("supplies.number"),
      render: (r) => (
        <>
          <strong>{r.number || `#${r.id}`}</strong>
          {r.is_opening ? <span className="badge" style={{ marginLeft: 6 }}>{t("supplies.openingBadge")}</span> : null}
          {r.currency && r.currency !== "KGS" ? <span className="badge" style={{ marginLeft: 6 }}>{r.currency}</span> : null}
          {r.possible_duplicate_of ? (
            <span className="badge warn" style={{ marginLeft: 6 }} title={t("supplies.dupeHint", { n: r.possible_duplicate_of })}>
              {t("supplies.dupeBadge")}
            </span>
          ) : null}
          {r.note ? <div className="muted" style={{ fontSize: 12 }}>{r.note}</div> : null}
        </>
      ),
    },
    { key: "received_on", label: t("supplies.date"), render: (r) => formatDate(r.received_on) },
    { key: "supplier_name", label: t("supplies.supplier"), render: (r) => r.supplier_name || <span className="muted">—</span> },
    { key: "lines", label: t("supplies.positions"), render: (r) => r.lines.length },
    // Закупочные цены, суммы и долг — администратору; складовщик принимает товар
    // (сервер всё равно отдаёт ему пустые поля).
    ...(isAdmin
      ? [
          { key: "total_cost", label: t("supplies.total"), render: (r) => som(r.total_cost) },
          {
            key: "discrepancy",
            label: t("supplies.diff"),
            // Ради этой колонки документ и заведён: сошлось с бумагой или нет.
            render: (r) =>
              r.stated_total == null ? (
                <span className="muted">—</span>
              ) : Number(r.discrepancy) === 0 ? (
                <span className="badge ok">{t("supplies.matches")}</span>
              ) : (
                <span style={{ color: "var(--danger-ink)", fontWeight: 600 }}>
                  {Number(r.discrepancy) > 0 ? "+" : ""}{formatNumber(r.discrepancy, { max: 2 })}
                </span>
              ),
          },
          {
            key: "debt",
            label: t("supplies.debt"),
            render: (r) =>
              r.is_opening ? (
                <span className="muted">—</span>
              ) : Number(r.debt) > 0 ? (
                <span style={{ color: "var(--danger-ink)", fontWeight: 600 }}>
                  {som(r.debt)}
                  {r.debt_foreign != null && Number(r.debt_foreign) > 0 ? (
                    <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>
                      {formatNumber(r.debt_foreign, { max: 2 })} {r.currency}
                    </div>
                  ) : null}
                </span>
              ) : Number(r.overpaid) > 0 ? (
                <span className="badge ok" title={t("supplies.creditHint")}>{t("supplies.credit", { sum: som(r.overpaid) })}</span>
              ) : (
                <span className="badge ok">{t("supplies.paid")}</span>
              ),
          },
        ]
      : []),
    {
      key: "actions",
      label: "",
      render: (r) => (
        <button className="secondary row-btn" onClick={() => setOpen(r)}>
          {t("supplies.openDoc")}
        </button>
      ),
    },
  ];

  const totalDebt = rows.reduce((s, r) => s + Number(r.debt || 0), 0);
  // Карточку поставщика (сальдо, платежи) видит тот, кому открыты деньги.
  const sections = [
    { key: "invoices", label: t("bills.tab") },
    { key: "intake", label: t("waste.tabIntake") },
    { key: "waste", label: t("waste.tabWaste") },
    ...(seesMoney ? [{ key: "suppliers", label: t("suppliers.tab") }] : []),
  ];

  // --- отходы ----------------------------------------------------------------
  // Сколько ушло со склада — метрами у рулона (так операцию мерили), иначе
  // в единице материала: кв.м у листа, своя у штучного.
  const wasteAmount = (r) => {
    if (r.metres_changed != null) return `${q2(-Number(r.metres_changed))} ${t("unit.METER")}`;
    const unit = r.material_is_roll ? t("unit.SQM") : t(`unit.${r.material_unit}`);
    return `${q2(-Number(r.quantity_changed))} ${unit}`;
  };
  const fmtDay = (iso) => formatDate(iso);
  const monthKey = today().slice(0, 7);
  const wasteMonth = waste.filter((r) => new Date(r.happened_at).toLocaleDateString("sv-SE").slice(0, 7) === monthKey);
  const wasteMonthCost = wasteMonth.reduce((s, r) => s + Number(r.cost || 0), 0);
  const wasteColumns = [
    { key: "happened_at", label: t("waste.date"), render: (r) => fmtDay(r.happened_at) },
    { key: "material_name", label: t("checkout.material"), render: (r) => <strong>{r.material_name}</strong> },
    {
      key: "quantity_changed",
      label: t("waste.amount"),
      render: (r) => <span style={{ color: "var(--danger-ink)", fontWeight: 600, whiteSpace: "nowrap" }}>−{wasteAmount(r)}</span>,
    },
    // Себестоимость — только тем, кто видит деньги: складовщик записывает
    // брак, но почём цех его купил, ему знать незачем.
    ...(seesMoney
      ? [{ key: "cost", label: t("waste.cost"), render: (r) => (r.cost == null ? <span className="muted">—</span> : som(r.cost)) }]
      : []),
    { key: "reason", label: t("waste.reason"), render: (r) => <span className="muted journal-reason" title={r.reason || ""}>{r.reason || "—"}</span> },
    { key: "created_by_username", label: t("waste.who"), render: (r) => r.created_by_username || "—" },
  ];

  return (
    <>
      {/* В складском разделе страница стоит сама по себе (не вкладкой «Склада»)
          и получает свой заголовок. Приход вводит тот, кто принимает товар, —
          складовщик; раньше у него этого экрана не было вовсе. */}
      {!embedded && <h1>{t("nav.supply")}</h1>}
      {/* Приход и отход — два раздела одного экрана: мерки одни, знак разный. */}
      <Tabs
        id="supplies"
        panel={false}
        label={t("nav.supply")}
        style={{ marginTop: 0 }}
        value={section}
        onChange={setSection}
        tabs={sections}
      />

      {section === "invoices" && (
        <InvoicesPanel isAdmin={isAdmin} reloadKey={invoicesKey} onNew={() => startDraft("invoice")} onChanged={load}
          onEdit={(inv) => openInvoice(inv, "invoice")} onReceive={(inv) => openInvoice(inv, "supply")} />
      )}

      {section === "intake" && (
        <>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <p className="muted" style={{ fontSize: 13, margin: 0, maxWidth: "60ch" }}>
              {t("supplies.hint")}
            </p>
            <div className="row" style={{ gap: 8, margin: 0 }}>
              {/* Список накладных файлом для Excel (XL-06): все, не только 100 на экране. */}
              <button
                type="button"
                className="secondary"
                onClick={() => downloadFile("/warehouse/supplies/", { export: "csv" }, "nakladnye.csv")}
              >
                {t("stock2.toExcel")}
              </button>
              <button onClick={() => startDraft()}>+ {t("supplies.newNoInvoice")}</button>
            </div>
          </div>

          <div className="stat-grid" style={{ margin: "14px 0" }}>
            <div className="stat">
              <div className="label">{t("supplies.statDocs")}</div>
              <div className="value">{rows.length}</div>
            </div>
            {isAdmin && (
              <>
                <div className="stat">
                  <div className="label">{t("supplies.statSum")}</div>
                  <div className="value">
                    {som(rows.filter((r) => !r.is_opening).reduce((s, r) => s + Number(r.total_cost || 0), 0))}
                  </div>
                </div>
                <div className="stat">
                  <div className="label">{t("supplies.statDebt")}</div>
                  <div className="value" style={totalDebt > 0 ? { color: "var(--danger-ink)" } : undefined}>
                    {som(totalDebt)}
                  </div>
                </div>
              </>
            )}
          </div>

          <DataTable
            columns={columns}
            rows={rows}
            rowClass={(r) => (r.possible_duplicate_of ? "warn" : "")}
          />
        </>
      )}

      {section === "waste" && (
        <>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <p className="muted" style={{ fontSize: 13, margin: 0, maxWidth: "60ch" }}>
              {t("waste.hint")}
            </p>
            <button onClick={() => setWasteOpen(true)}>+ {t("waste.new")}</button>
          </div>

          <div className="stat-grid" style={{ margin: "14px 0" }}>
            <div className="stat">
              <div className="label">{t("waste.statMonth")}</div>
              <div className="value">{wasteMonth.length} <span className="muted" style={{ fontSize: 13 }}>{t("waste.entries")}</span></div>
            </div>
            {seesMoney && (
              <div className="stat">
                <div className="label">{t("waste.statMonthCost")}</div>
                <div className="value" style={wasteMonthCost > 0 ? { color: "var(--danger-ink)" } : undefined}>
                  {som(wasteMonthCost)}
                </div>
              </div>
            )}
          </div>

          <h3 style={{ margin: "0 0 8px" }}>{t("waste.list")}</h3>
          <DataTable columns={wasteColumns} rows={waste} empty={t("waste.empty")} />
        </>
      )}

      {section === "suppliers" && seesMoney && (
        <SuppliersPanel
          canWrite={isAdmin}
          openId={supplierId}
          onOpenSupply={(id) => {
            api.get(`/warehouse/supplies/${id}/`).then((r) => setOpen(r.data)).catch(() => {});
          }}
          onChanged={load}
        />
      )}

      {wasteOpen && (
        <WasteModal
          materials={materials}
          onClose={() => setWasteOpen(false)}
          onDone={() => {
            loadWaste();
            // Остатки в выпадашках материалов — свежие, иначе второй отход
            // подряд проверялся бы по старому остатку.
            api
              .get("/warehouse/materials/", { params: { ordering: "name", page_size: 500 } })
              .then((r) => setMaterials(r.data.results));
          }}
        />
      )}

      {/* --- Просмотр накладной --- */}
      {open && (
        <Modal
          wide
          title={`${t("supplies.docTitle")} ${open.number || `#${open.id}`}`}
          onClose={() => setOpen(null)}
          footer={
            <>
              <button className="secondary" onClick={() => setPrinting(open)}>
                <Icon name="printer" size={16} /> {t("print.print")}
              </button>
              {isAdmin && !open.is_opening && Number(open.debt) > 0 && (
                <button onClick={() => setPaying(open)}>{t("supplies.payBtn")}</button>
              )}
              {isAdmin && !open.is_opening && (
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

          {/* Пять колонок на телефон не влезают — прокручиваем таблицу, а не
              выталкиваем за экран саму модалку. */}
          <div className="table-scroll" style={{ marginTop: 14 }}>
          <table className="table plain-table">
            <thead>
              <tr>
                <th>{t("common.name")}</th>
                <th>{t("supplies.received")}</th>
                {isAdmin && <th>{t("supplies.lineCost")}</th>}
                {isAdmin && <th>{t("supplies.unitCost")}</th>}
                <th>{t("supply.rollCode")}</th>
                {isAdmin && <th />}
              </tr>
            </thead>
            <tbody>
              {open.lines.map((l) => (
                <tr key={l.id}>
                  <td><strong>{l.material_name}</strong></td>
                  <td>{q2(l.quantity)} {l.unit}</td>
                  {isAdmin && (
                    <td>
                      {som(l.cost)}
                      {l.cost_fc != null && open.currency !== "KGS" ? (
                        <div className="muted" style={{ fontSize: 12 }}>{formatNumber(l.cost_fc, { max: 2 })} {open.currency}</div>
                      ) : null}
                    </td>
                  )}
                  {isAdmin && <td>{q2(l.unit_cost)} <span className="muted">{"сом"}/{l.unit}</span></td>}
                  <td className="muted">{l.code || "—"}</td>
                  {isAdmin && (
                    <td>
                      <button className="secondary row-btn" onClick={() => setFixing(l)}>
                        {t("lotFix.button")}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {isAdmin && !open.is_opening && (
            <SupplyMoney supply={open} readOnly={false} onChanged={(s) => { setOpen(s); load(); }} />
          )}
          {isAdmin && !open.is_opening && (
            <>
              <h3 style={{ margin: "16px 0 6px" }}>{t("supplies.paymentsTitle")}</h3>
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
            </>
          )}
          <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
            {t("supplies.editHint")}
          </p>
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

      {/* --- Новая накладная --- */}
      {draft && (
        <Modal
          wide="mid"
          title={isInvoice ? (draft.invoice ? t("bills.n", { n: draft.invoice.label }) : t("bills.doc"))
            : draft.invoice ? t("bills.receiveTitle", { n: draft.invoice.label }) : t("supplies.newDoc")}
          onClose={() => setDraft(null)}
          footer={
            <button className="op-save" onClick={() => save()} disabled={busy}>
              {busy ? t("common.loading") : draftTotal > 0
                ? t(isInvoice ? "bills.saveSum" : "supplies.postSum", { sum: foreign ? `${formatNumber(draftTotal, { max: 2 })} ${draft.currency}` : som(draftTotal) })
                : t(isInvoice ? "bills.savePlain" : "supplies.postPlain")}
            </button>
          }
        >
          {draft.invoice && !isInvoice && (
            <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>{[t("bills.receiveHint"), prepaid > 0 ? t("bills.prepaid", { sum: som(prepaid) }) : ""].filter(Boolean).join(" ")}</p>
          )}
          <div className="sup-head">
            <div className="field">
              <label>{t("supplies.supplier")}</label>
              <RefSelect
                value={draft.supplier}
                options={suppliers}
                endpoint="/warehouse/suppliers/"
                onCreated={loadSuppliers}
                onChange={(v) => setField("supplier")(v ? Number(v) : "")}
              />
            </div>
            <Field label={t("supplies.number")}>
              <input value={draft.number} placeholder={t("supplies.asOnPaper")} onChange={(e) => setField("number")(e.target.value)} />
            </Field>
          </div>

          {/* Строка — материал, сколько, сумма. Размер берётся из карточки
              материала и открывается по нажатию. Блок из Excel (Ctrl+V) в любое
              поле раскладывается по строкам. */}
          <div className="sup-lines" onPaste={onGridPaste}>
            <div className="sup-line sup-cap" aria-hidden="true">
              <span>{t("checkout.material")}</span><span>{t("supplies.howMany")}</span>
              <span>{foreign ? `${t("supplies.sumShort")}, ${draft.currency}` : t("supplies.sumShort")}</span><span />
            </div>
            {draft.lines.map((l, i) => {
              const m = matById[String(l.material)];
              const qty = lineQuantity(l, m);
              const byQty = !m || !m.is_roll_material || l.form === "QTY";
              const [key, unit] = byQty ? ["quantity", m ? t(`unit.${m.unit}`) : ""]
                : l.form === "ROLL" ? ["length", t("supplies.unitM")] : ["sheet_count", t("supplies.unitSheets")];
              const noSize = !byQty && (!(Number(l.width) > 0) || (l.form === "SHEET" && !(Number(l.height) > 0)));
              const sizes = m && (l.open || noSize);
              const problem = showProblems ? lineProblem(l) : null;
              const size = byQty ? "" : l.form === "ROLL" ? t("supplies.rollW", { w: formatNumber(l.width, { max: 3 }) })
                : `${formatNumber(l.width, { max: 3 })} × ${formatNumber(l.height, { max: 3 })} ${t("supplies.unitM")}`;
              return (
                <div className="sup-item" key={i}>
                  <div className="sup-line">
                    <select
                      aria-label={`${t("checkout.material")} ${i + 1}`}
                      aria-invalid={problem && !l.material ? true : undefined}
                      value={l.material}
                      onChange={(e) => pickMaterial(i, e.target.value)}
                    >
                      <option value="">{t("supplies.pickMaterial")}</option>
                      {materials.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                    <label className="stake-unit">
                      <input
                        type="number" step="any" inputMode="decimal" placeholder="0"
                        aria-label={`${t("supplies.howMany")} ${i + 1}`}
                        aria-invalid={problem && l.material && !(qty > 0) ? true : undefined}
                        value={l[key]} onChange={(e) => setLine(i, { [key]: e.target.value })}
                      />
                      <span>{unit}</span>
                    </label>
                    <label className="stake-unit">
                      <input
                        type="number" step="any" inputMode="decimal" placeholder="0"
                        aria-label={`${t("supplies.lineCost")} ${i + 1}`}
                        aria-invalid={problem && l.material && qty > 0 ? true : undefined}
                        value={l.cost} onChange={(e) => setLine(i, { cost: e.target.value })}
                      />
                      <span>{foreign ? draft.currency : t("supplies.currencySom")}</span>
                    </label>
                    {draft.lines.length > 1 ? (
                      <button type="button" className="ghost" onClick={() => dropLine(i)} aria-label={t("common.delete")}><Icon name="x" size={16} /></button>
                    ) : <span />}
                  </div>
                  {m && !sizes && (
                    <button type="button" className="ghost sup-size" onClick={() => setLine(i, { open: true })}>
                      {[size, qty > 0 && !byQty ? `${q2(qty)} ${t("unit.SQM")}` : "", l.code].filter(Boolean).join(" · ") || t("supplies.lineMore")}
                      {size ? <u>{t("supplies.change")}</u> : null}
                    </button>
                  )}
                  {sizes && (
                    <div className="sup-sizes">
                      {m.is_roll_material && (
                        <Field label={t("supply.form")}>
                          <select value={l.form} onChange={(e) => pickForm(i, e.target.value)}>
                            <option value="SHEET">{t("supply.formSheet")}</option>
                            <option value="ROLL">{t("supply.formRoll")}</option>
                            <option value="QTY">{t("supply.formQty")}</option>
                          </select>
                        </Field>
                      )}
                      {!byQty && (
                        <Field label={t("supply.width")}>
                          <input type="number" step="any" inputMode="decimal" value={l.width} onChange={(e) => setLine(i, { width: e.target.value, open: true })} />
                        </Field>
                      )}
                      {!byQty && l.form === "SHEET" && (
                        <Field label={t("supply.height")}>
                          <input type="number" step="any" inputMode="decimal" value={l.height} onChange={(e) => setLine(i, { height: e.target.value, open: true })} />
                        </Field>
                      )}
                      <Field label={t("supply.rollCode")}>
                        <input value={l.code} placeholder={t("fin3.optional")} onChange={(e) => setLine(i, { code: e.target.value })} />
                      </Field>
                    </div>
                  )}
                  {widthDiffers(l, m) && <p className="field-error">{t("supplies.widthDiffers", { width: m.roll_width })}</p>}
                  {problem && <p className="field-error" role="alert">{problem}</p>}
                </div>
              );
            })}
            <div className="sup-add">
              <button type="button" className="ghost fin-more" onClick={addLine}>+ {t("supplies.addLine")}</button>
              <button type="button" className="ghost" onClick={() => setPasteOpen(true)}>{t("supplies.pasteBtn")}</button>
            </div>
          </div>

          {/* Всё, что бывает не в каждой накладной, — кнопками. Открытый блок
              встаёт над оставшимися кнопками (order в стилях). */}
          <div className="sup-extra">
            {isAdmin && !draft.is_opening && (
              <>
                {draft.cargo ? (
                  <section className="sup-sec">
                    <div className="sup-sec-head">
                      <strong>{t("cargo.title")}</strong>
                      <button type="button" className="ghost" onClick={() => setField("cargo")(null)}>{t("cargo.remove")}</button>
                    </div>
                    <CargoFields value={draft.cargo} onChange={setField("cargo")} suppliers={suppliers} onSuppliers={loadSuppliers} />
                    {cargoSom > 0 && goodsSom > 0 && (
                      <p className="muted sup-note">{t("cargo.preview", { total: som(goodsSom + cargoSom), percent: formatNumber((cargoSom * 100) / goodsSom, { max: 1 }) })}</p>
                    )}
                  </section>
                ) : <button type="button" className="pill" onClick={() => setField("cargo")(emptyCargo())}>+ {t("cargo.short")}</button>}
                <StakesEditor compact value={draft.stakes} onChange={setField("stakes")} total={goodsSom + cargoSom} lines={landedLines} />
                {draft.pay ? (
                  <section className="sup-sec">
                    <div className="sup-sec-head">
                      <strong>{t("supplies.paidTo")}</strong>
                      <button type="button" className="ghost" onClick={() => setDraft((d) => ({ ...d, pay: null, paid_amount: "" }))}>{t("supplies.onCredit")}</button>
                    </div>
                    <div className="sup-pay">
                      <Segmented label={t("supplies.paidTo")} value={draft.pay} onChange={setField("pay")}
                        options={[{ key: "FULL", label: t("supplies.payAll") }, { key: "PART", label: t("supplies.payPart") }]} />
                      {draft.pay === "PART" && (
                        <label className="stake-unit">
                          <input type="number" step="any" inputMode="decimal" placeholder="0" aria-label={t("supplies.paidTo")}
                            value={draft.paid_amount} onChange={(e) => setField("paid_amount")(e.target.value)} />
                          <span>{t("supplies.currencySom")}</span>
                        </label>
                      )}
                      <Segmented label={t("suppliersDebt.account")} value={draft.paid_account} onChange={setField("paid_account")}
                        options={[{ key: "CASH", label: t("fin3.cashShort") }, { key: "BANK", label: t("fin3.bankShort") }]} />
                    </div>
                    {foreign && draft.pay === "PART" && Number(draft.paid_amount) > 0 && ratePositive && (
                      <p className="muted sup-note">{t("supplies.paidSomHint", { fc: formatNumber(Number(draft.paid_amount) / Number(draft.rate), { max: 2 }), cur: draft.currency })}</p>
                    )}
                  </section>
                ) : (isInvoice && draft.invoice) || (prepaid > 0 && payFull <= 0) ? null : <button type="button" className="pill" onClick={() => setField("pay")("FULL")}>+ {t("supplies.paidNow")}</button>}
              </>
            )}
            {draft.more ? (
              <section className="sup-sec">
                <div className="op-grid three">
                  <Field label={t("supplies.date")}>
                    <input type="date" value={draft.received_on} onChange={(e) => setField("received_on")(e.target.value)} />
                  </Field>
                  {isAdmin && (
                    <Field label={t("supplies.currency")}>
                      <select
                        value={draft.currency}
                        disabled={draft.is_opening}
                        onChange={(e) => setDraft((d) => ({ ...d, currency: e.target.value, rate: e.target.value === "KGS" ? "" : d.rate }))}
                      >
                        {["KGS", "USD", "EUR", "RUB", "CNY", "KZT"].map((c) => (
                          <option key={c} value={c}>{c === "KGS" ? t("supplies.currencySom") : c}</option>
                        ))}
                      </select>
                    </Field>
                  )}
                  {foreign && (
                    <Field label={t("supplies.rate", { cur: draft.currency })}
                      error={showProblems && !ratePositive ? t("supplies.rateNeeded", { cur: draft.currency }) : undefined}>
                      <input type="number" step="any" inputMode="decimal" value={draft.rate} onChange={(e) => setField("rate")(e.target.value)} />
                    </Field>
                  )}
                  {!isInvoice && (
                    <Field label={foreign ? `${t("supplies.statedTotal")}, ${draft.currency}` : t("supplies.statedTotal")}>
                      <input type="number" step="any" inputMode="decimal" value={draft.stated_total} placeholder={t("supplies.statedPh")}
                        onChange={(e) => setField("stated_total")(e.target.value)} />
                    </Field>
                  )}
                  <Field label={t("supplies.note")}>
                    <input value={draft.note} placeholder={t("fin3.optional")} onChange={(e) => setField("note")(e.target.value)} />
                  </Field>
                </div>
                {foreign && <p className="muted sup-note">{t("supplies.foreignHint", { cur: draft.currency })}</p>}
                {isAdmin && !isInvoice && !draft.invoice && (
                  <label className="row" style={{ margin: 0, gap: 8, alignItems: "center", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={draft.is_opening}
                      onChange={(e) => setDraft((d) => ({
                        ...d, is_opening: e.target.checked,
                        ...(e.target.checked ? { currency: "KGS", rate: "", paid_amount: "", pay: null } : {}),
                      }))}
                    />
                    <span>{t("supplies.openingMode")}</span>
                  </label>
                )}
                {draft.is_opening && <p className="callout" style={{ margin: "10px 0 0" }}>{t("supplies.openingModeHint")}</p>}
              </section>
            ) : <button type="button" className="pill quiet" onClick={() => setField("more")(true)}>{draft.received_on !== today() || foreign ? t("supplies.dateMore", { date: formatDate(draft.received_on) }) : t("supplies.todayMore")}</button>}
          </div>

          {foreign && ratePositive && draftTotal > 0 && <p className="muted sup-note">≈ {som(draftTotal * Number(draft.rate))}</p>}
          {stated != null && stated > 0 && (
            <p className="sup-note" style={{ color: diff === 0 ? "var(--ok-ink)" : "var(--danger-ink)" }}>
              {diff === 0 ? t("supplies.matchesFull") : t("supplies.diffFull", { sum: som(Math.abs(diff)) })}
            </p>
          )}
        </Modal>
      )}

      {pasteOpen && (
        <Modal
          title={t("supplies.pasteBtn")}
          onClose={() => { setPasteOpen(false); setPasteText(""); }}
          footer={
            <>
              <button className="secondary" onClick={() => { setPasteOpen(false); setPasteText(""); }}>{t("common.cancel")}</button>
              <button
                disabled={!pasteText.trim()}
                onClick={() => {
                  if (pasteLines(pasteText)) { setPasteOpen(false); setPasteText(""); }
                }}
              >
                {t("supplies.pasteApply")}
              </button>
            </>
          }
        >
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>{t("supplies.pasteHelp")}</p>
          <textarea
            autoFocus rows={8} style={{ width: "100%" }} value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            aria-label={t("supplies.pasteBtn")}
          />
        </Modal>
      )}
    </>
  );
}
