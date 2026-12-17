import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import { formatNumber } from "../utils/format.js";
import { parseNumber } from "../utils/pasteTable.js";
import Field from "./Field.jsx";
import { Segmented } from "./finance/common.jsx";
import Icon from "./Icon.jsx";
import Modal from "./Modal.jsx";
import { useUI } from "./UIProvider.jsx";

// «Списать»: материал, сколько, почему (D-253). Лист считаем листами, рулон —
// метрами, штучное — штуками; размер куска, площадь и пачка открываются по
// «изменить», дата и примечание — под «Ещё». Каждая строка уходит обычным
// списанием, себестоимость выброшенного пишется в журнал склада.

const q2 = (n) => formatNumber(n, { max: 2 });
const today = () => new Date().toLocaleDateString("sv-SE");
const REASONS = ["DEFECT", "DAMAGE", "LOSS", "EXPIRY", "OTHER"];

const formsOf = (m) => (!m ? ["SHEET"] : !m.is_roll_material ? ["QTY"] : m.sells_by_metre ? ["ROLL", "AREA"] : ["SHEET", "AREA"]);
const newLine = (m) => {
  // Размера листа в карточке нет — считать листами не из чего, берём площадь.
  const form = m && formsOf(m)[0] === "SHEET" && !(Number(m.sheet_width) && Number(m.sheet_height)) ? "AREA" : formsOf(m)[0];
  return {
    material: m ? String(m.id) : "", form, amount: "", roll: "", open: false,
    width: form === "SHEET" && m?.sheet_width ? String(m.sheet_width) : "",
    height: form === "SHEET" && m?.sheet_height ? String(m.sheet_height) : "",
  };
};

/** Сколько уйдёт со склада — та же арифметика, что на сервере (`waste.line_quantity`). */
function lineQuantity(l, m, roll) {
  const n = (v) => parseNumber(v) || 0;
  if (!m) return 0;
  if (l.form === "ROLL") return (Number(roll?.width) || Number(m.roll_width) || 0) * n(l.amount);
  if (l.form === "SHEET") return n(l.width) * n(l.height) * n(l.amount);
  return n(l.amount);
}

export default function WasteModal({ material, onClose, onDone }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [materials, setMaterials] = useState(material ? [material] : []);
  const [rolls, setRolls] = useState([]);
  const [lines, setLines] = useState([newLine(material)]);
  const [reason, setReason] = useState("DEFECT");
  const [more, setMore] = useState(false);
  const [date, setDate] = useState(today());
  const [note, setNote] = useState("");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get("/warehouse/materials/", { params: { ordering: "name", page_size: 500 } })
      .then((r) => setMaterials(r.data.results)).catch(() => {});
    api.get("/warehouse/rolls/", { params: { page_size: 500 } })
      .then((r) => setRolls((r.data.results ?? r.data).filter((x) => Number(x.remaining_area) > 0))).catch(() => {});
  }, []);

  const matById = useMemo(() => Object.fromEntries(materials.map((m) => [String(m.id), m])), [materials]);
  const have = materials.filter((m) => Number(m.quantity) > 0);
  const setLine = (i, patch) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const rollOf = (l) => rolls.find((r) => String(r.id) === l.roll) || null;
  const lotsOf = (m) => (!m ? [] : rolls
    .filter((r) => r.material === m.id && r.form === (!m.is_roll_material ? "PIECE" : m.sells_by_metre ? "ROLL" : "SHEET"))
    .sort((a, b) => new Date(a.received_at) - new Date(b.received_at)));
  const baseUnit = (m) => (m.is_roll_material ? t("unit.SQM") : t(`unit.${m.unit || "PIECE"}`));
  const unitOf = (l, m) => (!m ? "" : l.form === "ROLL" ? t("unit.METER") : l.form === "SHEET" ? t("supplies.unitSheets") : baseUnit(m));
  const leftOf = (m) => (m.sells_by_metre && m.metres_remaining != null ? `${q2(m.metres_remaining)} ${t("unit.METER")}`
    : m.sheets_remaining != null ? `${q2(m.sheets_remaining)} ${t("warehouse.sheetsShort")}` : `${q2(m.quantity)} ${baseUnit(m)}`);

  const problem = (l) => {
    const m = matById[l.material];
    if (!m) return t("supplies.lineNeedsMaterial");
    const qty = lineQuantity(l, m, rollOf(l));
    if (!(qty > 0)) return t("stock4.howMuchGone");
    // Запас в 0,01 — округление последнего листа, его сервер снимает в ноль.
    if (qty > Number(m.quantity) + 0.01) return t("waste.notEnough", { left: leftOf(m) });
    return null;
  };
  const started = (l) => l.material || l.amount !== "";
  const filled = lines.filter(started);
  const shown = (l) => (tried || (l.amount !== "" && l.material) ? (started(l) || lines.length === 1 ? problem(l) : null) : null);

  async function save() {
    setTried(true);
    if (!filled.length || filled.some(problem)) return;
    setBusy(true);
    try {
      await api.post("/warehouse/waste/", {
        // Сегодня — нынешним временем: дата без часа встала бы раньше утренних записей.
        happened_on: date && date !== today() ? date : null,
        // Брак — обычный случай, его журнал и так пишет «Отход»; иную причину называем.
        note: [reason === "DEFECT" ? "" : t(`writeoffReason.${reason}`), note].filter(Boolean).join(": "),
        lines: filled.map((l) => {
          const amount = parseNumber(l.amount);
          return {
            material: Number(l.material), form: l.form, roll: l.roll ? Number(l.roll) : null,
            ...(l.form === "QTY" ? { quantity: amount } : l.form === "AREA" ? { area: amount } : l.form === "ROLL" ? { length: amount }
              : { width: parseNumber(l.width), height: parseNumber(l.height), sheet_count: amount }),
          };
        }),
      });
      toast(t("stock4.writtenOff"));
      onDone?.();
      onClose();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal wide={material ? false : "mid"} title={material ? t("stock4.writeOffOf", { name: material.name }) : t("stock3.writeOff")} onClose={onClose}
      footer={<button type="button" className="op-save" onClick={save} disabled={busy}>{busy ? t("common.loading") : t("stock3.writeOff")}</button>}>
      {lines.map((l, i) => {
        const m = matById[l.material];
        const lots = lotsOf(m);
        const err = shown(l);
        const roll = rollOf(l);
        const about = [
          l.form === "SHEET" ? `${q2(parseNumber(l.width))} × ${q2(parseNumber(l.height))} ${t("supplies.unitM")}` : l.form === "AREA" ? t("waste.formArea").toLowerCase() : "",
          roll ? roll.code || `№${roll.id}` : "",
        ].filter(Boolean).join(" · ");
        return (
          <div className="sup-item" key={i}>
            <div className={`sup-line no-sum${material ? " one" : ""}`}>
              {!material && (
                <select aria-label={`${t("checkout.material")} ${i + 1}`} value={l.material} aria-invalid={err && !m ? true : undefined}
                  onChange={(e) => setLine(i, { ...newLine(matById[e.target.value]), amount: "" })}>
                  <option value="">{t("supplies.pickMaterial")}</option>
                  {have.map((x) => <option key={x.id} value={x.id}>{x.name} — {leftOf(x)}</option>)}
                </select>
              )}
              <label className="stake-unit">
                <input type="text" inputMode="decimal" placeholder="0" autoFocus={!!material} aria-label={`${t("supplies.howMany")} ${i + 1}`}
                  aria-invalid={err && m ? true : undefined} value={l.amount} onChange={(e) => setLine(i, { amount: e.target.value })} />
                <span>{unitOf(l, m)}</span>
              </label>
              {lines.length > 1 && (
                <button type="button" className="ghost" onClick={() => setLines((ls) => ls.filter((_, k) => k !== i))} aria-label={t("common.delete")}><Icon name="x" size={16} /></button>
              )}
            </div>
            {m && !l.open && (
              <button type="button" className="ghost sup-size" onClick={() => setLine(i, { open: true })}>
                {[material ? t("stock4.have", { left: leftOf(m) }) : "", about].filter(Boolean).join(" · ")}
                {(m.is_roll_material || lots.length > 1) && <u>{t("supplies.change")}</u>}
              </button>
            )}
            {m && l.open && (
              <div className="sup-sizes">
                {formsOf(m).length > 1 && (
                  <Field label={t("waste.form")}>
                    <select value={l.form} onChange={(e) => setLine(i, { form: e.target.value, amount: "" })}>
                      {formsOf(m).map((f) => <option key={f} value={f}>{t(`waste.form${f[0]}${f.slice(1).toLowerCase()}`)}</option>)}
                    </select>
                  </Field>
                )}
                {l.form === "SHEET" && (
                  <>
                    <Field label={t("supply.width")}><input type="text" inputMode="decimal" value={l.width} onChange={(e) => setLine(i, { width: e.target.value })} /></Field>
                    <Field label={t("supply.height")}><input type="text" inputMode="decimal" value={l.height} onChange={(e) => setLine(i, { height: e.target.value })} /></Field>
                  </>
                )}
                {lots.length > 1 && (
                  <Field label={t("stock4.fromWhich")}>
                    <select value={l.roll} onChange={(e) => setLine(i, { roll: e.target.value })}>
                      <option value="">{t("stock4.oldestFirst")}</option>
                      {lots.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.code || `№${r.id}`} · {m.sells_by_metre && r.metres_remaining != null ? `${q2(r.metres_remaining)} ${t("unit.METER")}` : `${q2(r.remaining_area)} ${baseUnit(m)}`}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
              </div>
            )}
            {err && <p className="field-error" role="alert">{err}</p>}
          </div>
        );
      })}
      {!material && <button type="button" className="ghost fin-more" onClick={() => setLines((ls) => [...ls, newLine()])}>+ {t("supplies.addLine")}</button>}

      <div className="field" style={{ marginTop: 14 }}>
        <label>{t("waste.reason")}</label>
        <Segmented label={t("waste.reason")} value={reason} onChange={setReason} options={REASONS.map((key) => ({ key, label: t(`writeoffReason.${key}`) }))} />
      </div>
      {more ? (
        <div className="op-grid">
          <Field label={t("waste.date")}><input type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label={t("supplies.note")}><input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("waste.notePh")} /></Field>
        </div>
      ) : <button type="button" className="pill quiet" onClick={() => setMore(true)}>{t("stock4.todayNote")}</button>}
    </Modal>
  );
}
