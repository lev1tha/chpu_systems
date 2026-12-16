import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import CountWarning, { needsZeroConfirm } from "../../components/CountWarning.jsx";
import StockJournal from "../../components/StockJournal.jsx";
import { useUI } from "../../components/UIProvider.jsx";
import Modal from "../../components/Modal.jsx";
import WasteModal from "../../components/WasteModal.jsx";
import { parseNumber } from "../../utils/pasteTable.js";

// Module-level so they keep a stable identity across renders — defining these
// inside the component remounts the inputs on every keystroke (focus loss).
const Field = ({ label, children }) => (
  <div className="field">
    <label>{label}</label>
    {children}
  </div>
);
// Текстовое поле с десятичной клавиатурой: «17,8608» с запятой, как в Excel
// (type=number на запятой отдавал пустую строку).
const Num = ({ value, onChange }) => (
  <input
    type="text"
    inputMode="decimal"
    value={value}
    aria-invalid={value !== "" && parseNumber(value) == null ? "true" : undefined}
    onChange={(e) => onChange(e.target.value)}
  />
);
const today = () => new Date().toLocaleDateString("sv-SE");
// Листовой материал считают листами (XL-03/STK-08): сервер переводит их в кв.м
// по площади листа без округления до сотых.
const bySheet = (m) => !!(m && m.is_roll_material && !m.sells_by_metre && Number(m.piece_area) > 0);
const num = (v) => parseNumber(v);
const q4 = (n) => (Math.round(n * 10000) / 10000).toString();
// Переключатель «листы / кв.м» — внизу того же поля.
const UnitToggle = ({ value, onChange, t }) => (
  <div className="tabs" style={{ marginBottom: 10 }}>
    {[[true, t("warehouse.unitSheet")], [false, t("unit.SQM")]].map(([key, label]) => (
      <button key={String(key)} type="button" className={value === key ? "active" : ""} onClick={() => onChange(key)}>
        {label}
      </button>
    ))}
  </div>
);
const MaterialSelect = ({ value, onChange, materials, t }) => (
  <select value={value} onChange={onChange}>
    <option value="">—</option>
    {materials.map((m) => (
      <option key={m.id} value={m.id}>
        {/* Рулон меряют метрами — их и показываем, а не квадраты. */}
        {m.name} ({t("supply.currentStock")}:{" "}
        {m.sells_by_metre && m.metres_remaining != null
          ? `${m.metres_remaining} ${t("unit.METER")}`
          : `${m.quantity} ${t(`unit.${m.unit}`)}`})
      </option>
    ))}
  </select>
);

// «Движение»: журнал склада, а пересчёт и списание — кнопками над ним. Формы
// «Списание» и «Отход (брак)» были двумя окнами об одном: осталось одно,
// с причиной (D-227).
export default function Supply({ embedded = false, onSheet }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [form, setForm] = useState(null);      // "inventory" | "waste"
  const [journalKey, setJournalKey] = useState(0);
  const [materials, setMaterials] = useState([]);
  const [busy, setBusy] = useState(false);

  const INV0 = { material: "", counted_quantity: "", reason: "", inSheets: true, day: today(), zeroOk: false };
  const [inv, setInv] = useState(INV0);

  function load() {
    // page_size: каталог нужен целиком — это выпадающий список, а не таблица.
    api
      .get("/warehouse/materials/", { params: { ordering: "name", page_size: 200 } })
      .then((r) => setMaterials(r.data.results));
  }
  useEffect(load, []);

  const stockOf = (id) => {
    const m = materials.find((x) => x.id === Number(id));
    return m ? Number(m.quantity) : null;
  };
  const materialOf = (id) => materials.find((x) => x.id === Number(id)) || null;
  const invMat = materialOf(inv.material);
  const invSheets = bySheet(invMat) && inv.inSheets;
  const invQty = num(inv.counted_quantity);
  const invArea = invQty == null ? null : invSheets ? invQty * Number(invMat.piece_area) : invQty;
  const invCur = Number(invMat?.quantity) || 0;
  const invBlocked = needsZeroConfirm(invCur, invArea) && !inv.zeroOk;

  async function run(fn) {
    setBusy(true);
    try {
      await fn();
      toast(t("supply.done"));
      load();
    } catch (e) {
      const data = e.response?.data;
      const first = data && (data.detail || (typeof data === "object" ? Object.values(data)[0] : data));
      toast(Array.isArray(first) ? first[0] : first || t("common.error"), "error");
    } finally {
      setBusy(false);
    }
  }

  const submitInventory = () =>
    run(async () => {
      await api.post("/warehouse/materials/adjust/", {
        material: Number(inv.material),
        ...(invSheets ? { counted_sheets: invQty } : { counted_quantity: invQty }),
        reason: inv.reason,
        happened_on: inv.day || null,
      });
      setInv(INV0);
      setForm(null);
      setJournalKey((n) => n + 1);
    });

  return (
    <>
      {!embedded && <h1>{t("supply.title")}</h1>}
      <div className="mat-bar">
        <button type="button" onClick={() => setForm("inventory")}>{t("stock3.count")}</button>
        <button type="button" className="secondary" onClick={() => setForm("waste")}>{t("stock3.writeOff")}</button>
        {onSheet && <button type="button" className="pill" onClick={onSheet}>{t("warehouse.tabSheet")}</button>}
      </div>
      <StockJournal key={journalKey} />

      {form === "waste" && (
        <WasteModal materials={materials} onClose={() => setForm(null)} onDone={() => { load(); setJournalKey((n) => n + 1); }} />
      )}
      {form === "inventory" && (
        <Modal title={t("stock3.count")} onClose={() => setForm(null)}
          footer={
            <button className="op-save" onClick={submitInventory} disabled={busy || !inv.material || invQty == null || invQty < 0 || invBlocked}>
              {t("stock3.countSave")}
            </button>
          }>
          <Field label={t("checkout.material")}>
            {/* Рулонных материалов здесь нет: их сверяют промером КАЖДОГО рулона
                и в метрах (Склад → «Промер»), а общее число в кв.м списывало бы
                расхождение FIFO со старейшего рулона. Сервер такую правку и не
                примет — не предлагаем то, что не сработает. */}
            <MaterialSelect
              value={inv.material}
              onChange={(e) => setInv({ ...inv, material: e.target.value })}
              materials={materials.filter((m) => !m.sells_by_metre)}
              t={t}
            />
          </Field>
          {materials.some((m) => m.sells_by_metre) && (
            <p className="muted" style={{ fontSize: 12, marginTop: -6 }}>{t("warehouse.rollStockByMeasure")}</p>
          )}
          {bySheet(invMat) && (
            <UnitToggle value={inv.inSheets} onChange={(v) => setInv({ ...inv, inSheets: v, counted_quantity: "" })} t={t} />
          )}
          <Field label={`${t("supply.counted")}${invSheets ? `, ${t("warehouse.unitSheet")}` : ""}`}>
            <Num value={inv.counted_quantity} onChange={(v) => setInv({ ...inv, counted_quantity: v, zeroOk: false })} />
          </Field>
          <Field label={t("stock2.countedOn")}>
            <input type="date" value={inv.day} max={today()} onChange={(e) => setInv({ ...inv, day: e.target.value })} />
          </Field>
          {inv.material && invArea != null && (
            <div className="card" style={{ background: "var(--canvas)", padding: 12, marginBottom: 14 }}>
              <div className="crow"><span className="k">{t("supply.becomes")}</span><strong>{stockOf(inv.material)} → {q4(invArea)}</strong></div>
            </div>
          )}
          {inv.material && (
            <CountWarning
              material={invMat}
              cur={invCur}
              target={invArea}
              confirmed={inv.zeroOk}
              onConfirm={(v) => setInv({ ...inv, zeroOk: v })}
            />
          )}
          <Field label={t("supply.reason")}>
            <input value={inv.reason} onChange={(e) => setInv({ ...inv, reason: e.target.value })} />
          </Field>
        </Modal>
      )}
    </>
  );
}
