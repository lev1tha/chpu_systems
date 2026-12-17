import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import { formatDate, formatMoney, formatNumber } from "../../utils/format.js";
import { looksLikeTable, money2, parseNumber, parseTable } from "../../utils/pasteTable.js";
import Field, { focusFirstInvalid } from "../Field.jsx";
import { Segmented } from "../finance/common.jsx";
import Icon from "../Icon.jsx";
import Modal from "../Modal.jsx";
import RefSelect from "../RefSelect.jsx";
import { useUI } from "../UIProvider.jsx";
import CargoFields, { cargoPayload, emptyCargo } from "./CargoFields.jsx";
import StakesEditor, { stakesPayload, stakesProblem } from "./StakesEditor.jsx";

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
// Материал сам подсказывает форму прихода: акрил листами, плёнка рулоном,
// крепёж количеством. Ширина партии — из карточки.
const formOf = (m) => (!m ? "SHEET" : !m.is_roll_material ? "QTY" : m.intake_form || "SHEET");
const presetDims = (m, form) => ({
  width:
    form === "SHEET" && m?.sheet_width ? String(m.sheet_width)
    : form === "ROLL" && m?.roll_width ? String(m.roll_width)
    : "",
  height: form === "SHEET" && m?.sheet_height ? String(m.sheet_height) : "",
});

// `invoice` — заявка, которую правят или по которой принимают товар.
function newDraft({ mode = "supply", invoice, material }) {
  if (invoice) {
    return {
      ...invoice.form, stakes: null, funds: null, mode, invoice: { id: invoice.id, label: invoice.label, paid: Number(invoice.paid) },
      received_on: mode === "invoice" ? invoice.issued_on : today(), pay: null, paid_amount: "", more: false,
    };
  }
  const form = formOf(material);
  return {
    mode, invoice: null, funds: null,
    number: "", supplier: "", received_on: today(), stated_total: "",
    // Счёт по умолчанию — наличные: сервер не принимает оплату без счёта
    // (она не попадала в кассу), а «забыл выбрать» хуже, чем лишний щелчок.
    paid_amount: "", paid_account: "CASH", note: "",
    currency: "KGS", rate: "", is_opening: false,
    cargo: null, stakes: null,
    // Не вписано — в долг поставщику. «FULL» — вся сумма, «PART» — часть.
    pay: null, more: false,
    lines: [{ ...EMPTY_LINE, ...(material ? { material: material.id, form, ...presetDims(material, form) } : {}) }],
  };
}

/** Приход или заявка поставщику. `mode`: "supply" — товар на складе, "invoice" —
 *  заявка, товара ещё нет. Складовщик вписывает только количество: сумму и чьи
 *  деньги назовёт администратор (D-250). */
export default function SupplyForm({ mode = "supply", invoice = null, material = null, orders = [], onOrder, onClose, onSaved }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const { isAdmin } = useAuth();
  const [materials, setMaterials] = useState(material ? [material] : []);
  const [suppliers, setSuppliers] = useState([]);
  const [draft, setDraft] = useState(() => newDraft({ mode, invoice, material }));
  const [busy, setBusy] = useState(false);
  // Ошибки строк подсвечиваются после первой попытки сохранить.
  const [showProblems, setShowProblems] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");

  const loadSuppliers = () => api.get("/warehouse/suppliers/").then((r) => setSuppliers(r.data.results || r.data));
  useEffect(() => {
    loadSuppliers().catch(() => {});
    api.get("/warehouse/materials/", { params: { ordering: "name", page_size: 500 } })
      .then((r) => setMaterials(r.data.results)).catch(() => toast(t("common.error"), "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const matById = useMemo(
    () => Object.fromEntries(materials.map((m) => [String(m.id), m])),
    [materials]
  );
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
  function pickMaterial(i, id) {
    const m = matById[String(id)];
    const form = formOf(m);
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
    if (isAdmin && (l.cost === "" || Number.isNaN(Number(l.cost)) || Number(l.cost) < 0)) return t("supplies.lineNeedsCost");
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
    if (isAdmin && !isInvoice && !draft.is_opening && !draft.funds) {
      setShowProblems(true);
      toast(t("stock3.whoseNeeded"), "error");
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
          ...(!isAdmin ? {} : foreign ? { cost_fc: Number(l.cost) } : { cost: Number(l.cost) }),
          code: l.code,
        })),
      };
      if (isInvoice) {
        const { paid_amount, paid_account, is_opening, received_on, stated_total, ...body } = payload;
        const form = { ...draft };
        ["mode", "invoice", "pay", "paid_amount"].forEach((k) => delete form[k]);
        const send = { body, form, issued_on: received_on, ...(paid > 0 ? { pay: { amount: paid, account: paid_account } } : {}) };
        await (draft.invoice ? api.put(`/warehouse/purchase-invoices/${draft.invoice.id}/`, send) : api.post("/warehouse/purchase-invoices/", send));
        toast(t("bills.saved"));
        onSaved?.();
        onClose();
        return;
      }
      if (draft.invoice) payload.invoice = draft.invoice.id;
      const { data: posted } = await api.post("/warehouse/supplies/", payload);
      // Лист не того размера, что в карточке (F7), — сказать сразу, пока
      // пачка ещё у ворот: продаётся лист по площади из карточки.
      (posted?.warnings || []).forEach((w) => toast(w.message, "error"));
      toast(t(isAdmin ? "supplies.posted" : "stock4.postedNoPrice"));
      onSaved?.(posted);
      onClose();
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
      const form = formOf(m);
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

  return (
    <>
        <Modal
          wide="mid"
          title={isInvoice ? (draft.invoice ? t("bills.n", { n: draft.invoice.label }) : t("bills.doc"))
            : draft.invoice ? t("bills.receiveTitle", { n: draft.invoice.label }) : t("supplies.newDoc")}
          onClose={onClose}
          footer={
            <button className="op-save" onClick={() => save()} disabled={busy}>
              {busy ? t("common.loading") : isAdmin && draftTotal > 0
                ? t(isInvoice ? "bills.saveSum" : "supplies.postSum", { sum: foreign ? `${formatNumber(draftTotal, { max: 2 })} ${draft.currency}` : som(draftTotal) })
                : t(isInvoice ? "bills.savePlain" : "supplies.postPlain")}
            </button>
          }
        >
          {draft.invoice && !isInvoice && (
            <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>{[t("bills.receiveHint"), prepaid > 0 ? t("bills.prepaid", { sum: som(prepaid) }) : ""].filter(Boolean).join(" ")}</p>
          )}
          {/* Ждём этот товар по заявке — принять по ней, а не вторым приходом. */}
          {orders.length > 0 && (
            <div className="fin-info order-hint">
              <span>{t("stock4.orderWaiting")}</span>
              {orders.map((o) => (
                <button type="button" className="secondary row-btn" key={o.id} onClick={() => onOrder(o)}>{o.label} · {o.supplier_name}</button>
              ))}
            </div>
          )}
          {!isAdmin && <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>{t("stock4.priceByAdmin")}</p>}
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
          <div className={`sup-lines${isAdmin ? "" : " no-sum"}`} onPaste={onGridPaste}>
            <div className="sup-line sup-cap" aria-hidden="true">
              <span>{t("checkout.material")}</span><span>{t("supplies.howMany")}</span>
              {isAdmin && <span>{foreign ? `${t("supplies.sumShort")}, ${draft.currency}` : t("supplies.sumShort")}</span>}<span />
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
                    {isAdmin && (
                      <label className="stake-unit">
                        <input
                          type="number" step="any" inputMode="decimal" placeholder="0"
                          aria-label={`${t("supplies.lineCost")} ${i + 1}`}
                          aria-invalid={problem && l.material && qty > 0 ? true : undefined}
                          value={l.cost} onChange={(e) => setLine(i, { cost: e.target.value })}
                        />
                        <span>{foreign ? draft.currency : t("supplies.currencySom")}</span>
                      </label>
                    )}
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
                            {isAdmin && <option value="QTY">{t("supply.formQty")}</option>}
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
                {/* Участник — только когда товар на складе: в счёте его нет (D-232). */}
                {!isInvoice && (
                  <section className={`sup-sec${showProblems && !draft.funds ? " sup-need" : ""}`} style={{ order: -1 }}>
                    <StakesEditor value={draft.stakes} chosen={draft.funds} onChoose={setField("funds")} onChange={setField("stakes")}
                      total={goodsSom + cargoSom} lines={landedLines} />
                    {!draft.funds && <p className={showProblems ? "field-error" : "muted"} style={{ margin: "8px 0 0", fontSize: 13 }}>{t("stock3.whoseNeeded")}</p>}
                  </section>
                )}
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
                  {isAdmin && !isInvoice && (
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
            ) : <button type="button" className="pill quiet" onClick={() => setField("more")(true)}>{draft.received_on !== today() || foreign ? t("supplies.dateMore", { date: formatDate(draft.received_on) }) : t(isAdmin ? "supplies.todayMore" : "stock4.todayMore")}</button>}
          </div>

          {foreign && ratePositive && draftTotal > 0 && <p className="muted sup-note">≈ {som(draftTotal * Number(draft.rate))}</p>}
          {stated != null && stated > 0 && (
            <p className="sup-note" style={{ color: diff === 0 ? "var(--ok-ink)" : "var(--danger-ink)" }}>
              {diff === 0 ? t("supplies.matchesFull") : t("supplies.diffFull", { sum: som(Math.abs(diff)) })}
            </p>
          )}
        </Modal>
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
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>{t(isAdmin ? "supplies.pasteHelp" : "stock4.pasteHelp")}</p>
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
