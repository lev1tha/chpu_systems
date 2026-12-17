import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import { formatMoney, formatNumber } from "../utils/format.js";
import { parseNumber } from "../utils/pasteTable.js";
import Field from "./Field.jsx";
import Modal from "./Modal.jsx";
import { useUI } from "./UIProvider.jsx";

// Пересчёт склада (D-252): вписал, сколько на полке, — остаток стал таким.
// `material` — один материал из его карточки, без него — весь список: впишите
// только то, что посчитали. Рулонный материал — по каждому рулону, в метрах.
//
// Расхождение идёт в журнал «Инвентаризацией», у рулона — ещё и актом промера.

const q2 = (n) => formatNumber(n, { max: 2 });
const today = () => new Date().toLocaleDateString("sv-SE");
const REASONS = ["SUPPLIER", "CUTTING", "DAMAGE", "MISCOUNT", "OTHER"];

export default function CountModal({ material, onClose, onDone }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [materials, setMaterials] = useState(material ? [material] : null);
  const [rolls, setRolls] = useState(null);
  const [search, setSearch] = useState("");
  const [empties, setEmpties] = useState(!!material);
  const [got, setGot] = useState({});        // ключ строки → вписанное
  const [bySqm, setBySqm] = useState({});    // лист посчитали площадью
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [day, setDay] = useState(today());
  const [more, setMore] = useState(false);
  const [zeroOk, setZeroOk] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const fail = (e) => toast(apiError(e, t("common.loadFailed")), "error");
    if (!material) {
      api.get("/warehouse/materials/", { params: { ordering: "name", page_size: 500 } }).then((r) => setMaterials(r.data.results)).catch(fail);
    }
    if (!material || material.sells_by_metre) {
      api.get("/warehouse/rolls/", { params: { page_size: 500, ...(material ? { material: material.id } : {}) } })
        .then((r) => setRolls((r.data.results ?? r.data).filter((x) => x.form === "ROLL" && Number(x.width) > 0))).catch(fail);
    } else setRolls([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows = useMemo(() => {
    if (!materials || !rolls) return null;
    return materials.flatMap((m) => {
      const value = Number(m.stock_value) || 0;
      const qty = Number(m.quantity) || 0;
      const price = qty > 0 && value > 0 ? value / qty : Number(m.purchase_price) || 0;
      if (m.sells_by_metre) {
        return rolls.filter((r) => r.material === m.id && Number(r.remaining_area) > 0)
          .sort((a, b) => new Date(a.received_at) - new Date(b.received_at))
          .map((r) => ({ key: `r${r.id}`, roll: r, name: m.name, sub: r.code || `№${r.id}`, now: Number(r.metres_remaining), expected: r.metres_remaining,
            unit: t("unit.METER"), factor: 1, price: price * Number(r.width) }));
      }
      const sheet = m.is_roll_material ? Number(m.piece_area) || 0 : 0;
      const key = `m${m.id}`;
      const sheets = sheet > 0 && !bySqm[key];
      return [{ key, material: m, name: m.name, now: qty, expected: m.quantity, sheet, sheets, factor: sheets ? sheet : 1, price,
        short: sheets ? t("warehouse.sheetsShort") : undefined,
        unit: sheets ? t("supplies.unitSheets") : m.is_roll_material ? t("unit.SQM") : t(`unit.${m.unit || "PIECE"}`) }];
    });
  }, [materials, rolls, bySqm, t]);

  const value = (r) => parseNumber(got[r.key] ?? "");
  const filled = (r) => (got[r.key] ?? "").trim() !== "";
  const delta = (r) => value(r) * r.factor - r.now;
  const q = search.trim().toLowerCase();
  const visible = (rows || []).filter((r) => filled(r) || ((empties || r.now > 0) && (!q || `${r.name} ${r.sub || ""}`.toLowerCase().includes(q))));
  const done = (rows || []).filter(filled);
  const bad = done.some((r) => value(r) == null || value(r) < 0);
  const zeros = done.filter((r) => value(r) === 0 && r.now > 0);
  const sum = (sign) => done.reduce((s, r) => (value(r) != null && delta(r) * sign > 1e-6 ? s + Math.abs(delta(r)) * r.price : s), 0);
  const [lack, extra] = bad ? [0, 0] : [sum(-1), sum(1)];
  const off = bad ? 0 : done.filter((r) => Math.abs(delta(r)) > 1e-4).length;

  async function save() {
    setBusy(true);
    try {
      const { data } = await api.post("/warehouse/materials/count/", {
        rows: done.map((r) => ({
          expected: r.expected,
          ...(r.roll ? { roll: r.roll.id, counted_metres: value(r) }
            : { material: r.material.id, ...(r.sheets ? { counted_sheets: value(r) } : { counted_quantity: value(r) }) }),
        })),
        reason: note.trim(), reason_code: reason,
        // Сегодня — сегодняшним днём: отдельная дата в журнале тогда лишняя.
        ...(day && day !== today() ? { happened_on: day } : {}),
      });
      toast(data.changed.length ? t("stock4.counted", { n: data.checked, off: data.changed.length }) : t("stock4.countedSame", { n: data.checked }));
      onDone?.();
      onClose();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal wide={material ? false : "mid"} title={material ? t("stock4.countOf", { name: material.name }) : t("stock4.countAll")} onClose={onClose}
      footer={(
        <button type="button" className="op-save" onClick={save} disabled={busy || !done.length || bad || (zeros.length > 0 && !zeroOk)}>
          {busy ? t("common.loading") : material || !done.length ? t("stock3.countSave") : t("stock4.countSaveN", { n: done.length })}
        </button>
      )}>
      {!material && (
        <>
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>{t("stock4.countHint")}</p>
          <input className="search" type="search" aria-label={t("common.search")} placeholder={t("common.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
        </>
      )}
      {!rows ? <p className="muted">{t("common.loading")}</p> : (
        <div className={material ? undefined : "count-list"}>
          {visible.map((r) => {
            const v = value(r);
            const d = filled(r) && v != null && v >= 0 ? delta(r) / r.factor : null;
            return (
              <div className="count-row" key={r.key}>
                <div className="count-name">
                  {(!material || r.sub) && <strong>{material ? r.sub : r.name}{!material && r.sub ? ` · ${r.sub}` : ""}</strong>}
                  <span className="muted">{t("stock4.inSystem", { n: `${q2(r.now / r.factor)} ${r.short || r.unit}` })}</span>
                  {d != null && (Math.abs(d * r.factor) <= 1e-4
                    ? <span className="count-ok">{t("stock4.same")}</span>
                    : <span className={d < 0 ? "count-less" : "count-ok"}>{d > 0 ? "+" : "−"}{q2(Math.abs(d))} {r.short || r.unit}</span>)}
                </div>
                <div>
                  <label className="stake-unit">
                    <input type="text" inputMode="decimal" autoFocus={!!material && visible[0] === r} aria-label={`${t("supply.counted")}: ${[r.name, r.sub].filter(Boolean).join(" ")}`}
                      aria-invalid={filled(r) && (v == null || v < 0) ? "true" : undefined} value={got[r.key] ?? ""}
                      onChange={(e) => { setGot((g) => ({ ...g, [r.key]: e.target.value })); setZeroOk(false); }} />
                    <span>{r.unit}</span>
                  </label>
                  {material && r.sheet > 0 && (
                    <button type="button" className="ghost sup-size" onClick={() => { setBySqm((b) => ({ ...b, [r.key]: !b[r.key] })); setGot({}); }}>
                      <u style={{ margin: 0 }}>{t(r.sheets ? "stock4.countSqm" : "stock4.countSheets")}</u>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {!visible.length && <p className="muted">{t(material?.sells_by_metre ? "stock4.noRolls" : "common.emptyFiltered")}</p>}
        </div>
      )}
      {!material && rows && (
        <label className="count-check">
          <input type="checkbox" checked={empties} onChange={(e) => setEmpties(e.target.checked)} /> {t("stock4.showEmpty")}
        </label>
      )}

      {off > 0 && (
        <div className="callout" role="note" style={{ margin: "14px 0 0" }}>
          {lack > 0 && <div>{t("countWarn.shortage", { money: formatMoney(lack) })}</div>}
          {extra > 0 && <div>{t("countWarn.surplus", { money: formatMoney(extra) })} {t("countWarn.surplusHint")}</div>}
          {!lack && !extra && <div>{t("stock4.diffGoes")}</div>}
          {zeros.length > 0 && (
            <label className="count-check">
              <input type="checkbox" checked={zeroOk} onChange={(e) => setZeroOk(e.target.checked)} />
              {t("stock4.zeroConfirm", { names: zeros.slice(0, 3).map((r) => r.sub || r.name).join(", ") + (zeros.length > 3 ? "…" : "") })}
            </label>
          )}
        </div>
      )}
      {more ? (
        <div className="op-grid" style={{ marginTop: 14 }}>
          <Field label={t("stock4.whyOff")}>
            <select value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="">{t("stock4.whyPlain")}</option>
              {REASONS.map((code) => <option key={code} value={code}>{t(`stocktake.reason${code}`)}</option>)}
            </select>
          </Field>
          <Field label={t("stock2.countedOn")}><input type="date" value={day} max={today()} onChange={(e) => setDay(e.target.value)} /></Field>
          <Field className="full" label={t("supplies.note")}><input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></Field>
        </div>
      ) : <button type="button" className="pill quiet" style={{ marginTop: 10 }} onClick={() => setMore(true)}>{t("stock4.todayReason")}</button>}
    </Modal>
  );
}
