import { useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import Modal from "./Modal.jsx";
import { sectionName, SECTIONS } from "./finance/sections.js";
import { useUI } from "./UIProvider.jsx";
import Field, { focusFirstInvalid } from "./Field.jsx";

// Свой вид расхода можно завести в любом из этих блоков. Роль в отчётах сервер
// выводит из блока: «Инвестиции» — покупка (от порога — амортизация), остальное —
// операционный расход.
const USER_BLOCKS = ["MATERIALS", "FIXED", "VARIABLE", "INVESTMENT"];

// Создание и правка вида расхода — строки финотчёта. Раньше виды были зашиты в
// код, и завести «Рекламу» или «Налоги» без правки исходников было нельзя.
export default function ExpenseKindFormModal({ kind, block, name, onClose, onSaved }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const isNew = !kind;
  const [form, setForm] = useState({
    name: kind?.name || name || "",
    block: kind?.block || block || "FIXED",
  });
  const [busy, setBusy] = useState(false);
  const [nameErr, setNameErr] = useState("");

  function save() {
    if (!form.name.trim()) {
      setNameErr(t("kinds.needName"));
      return focusFirstInvalid();
    }
    setNameErr("");
    setBusy(true);
    const req = isNew
      ? api.post("/finance/expense-kinds/", form)
      : api.patch(`/finance/expense-kinds/${kind.id}/`, form);
    req
      .then((r) => {
        toast(isNew ? t("kinds.created") : t("common.saved"));
        onSaved?.(r.data);
        onClose();
      })
      .catch((e) => toast(apiError(e, t("common.error")), "error"))
      .finally(() => setBusy(false));
  }

  async function remove() {
    if (!(await confirm(t("kinds.confirmDelete")))) return;
    setBusy(true);
    api
      .delete(`/finance/expense-kinds/${kind.id}/`)
      .then((r) => {
        // С историей вид не удаляется, а скрывается — иначе суммы прошлых
        // месяцев поехали бы задним числом.
        toast(r.data?.archived ? t("kinds.hidden") : t("kinds.deleted"));
        onSaved?.();
        onClose();
      })
      .catch((e) => toast(e.response?.data?.detail || t("common.error"), "error"))
      .finally(() => setBusy(false));
  }

  return (
    <Modal
      title={isNew ? t("kinds.newTitle") : t("kinds.editTitle")}
      onClose={onClose}
      footer={
        <>
          {!isNew && !kind.is_builtin && (
            <button className="ghost" style={{ color: "var(--danger-ink)" }} onClick={remove} disabled={busy}>
              {t("kinds.delete")}
            </button>
          )}
          <button className="secondary" onClick={onClose}>{t("common.cancel")}</button>
          <button onClick={save} disabled={busy}>{t("common.save")}</button>
        </>
      }
    >
      <Field label={t("kinds.name")} required error={nameErr}>
        <input
          autoFocus
          value={form.name}
          onChange={(e) => { setForm({ ...form, name: e.target.value }); setNameErr(""); }}
          placeholder={t("kinds.namePh")}
        />
      </Field>

      {/* Раздел встроенного вида менять нельзя: отчёт опирается на то, что
          транспорт лежит в «Материалах», а зарплаты — в «Постоянных». */}
      <fieldset className="kind-sections" disabled={!isNew && kind.is_builtin}>
        <legend>{t("kinds.block")}</legend>
        {SECTIONS.filter((s) => USER_BLOCKS.includes(s.block) || s.block === form.block).map(({ block: b }) => (
          <label key={b} className={form.block === b ? "on" : ""}>
            <input type="radio" name="kind-block" checked={form.block === b} onChange={() => setForm({ ...form, block: b })} />
            <span><strong>{sectionName(t, b)}</strong><small className="muted">{t(`fin3.section.${b}.hint`)}</small></span>
          </label>
        ))}
        {!isNew && kind.is_builtin && <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>{t("kinds.builtinHint")}</p>}
      </fieldset>

      {/* Галочки «уменьшает прибыль» больше нет (2026-10-07): свой вид —
          либо расход месяца, либо покупка в «Инвестициях». Со снятой галочкой
          деньги уходили из кассы, ни разу не появившись в ОПиУ. */}
      <p className="muted" style={{ fontSize: 12, margin: "10px 0 0" }}>
        {form.block === "INVESTMENT" ? t("kinds.investmentHint") : t("kinds.opexHint")}
      </p>
    </Modal>
  );
}
