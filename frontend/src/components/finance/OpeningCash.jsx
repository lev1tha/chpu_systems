import { useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { formatDate } from "../../utils/format.js";
import { parseNumber } from "../../utils/pasteTable.js";
import Field from "../Field.jsx";
import Modal from "../Modal.jsx";
import { useUI } from "../UIProvider.jsx";
import { som } from "./common.jsx";

// Остаток денег на начало периода. Вписывают один раз — там, где вести учёт
// начали; дальше он сам переходит с конца прошлого отчёта (D-245).
export default function OpeningCash({ info, period, onClose, onSaved }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  // Ввод остатка, попавший внутрь периода, — те же деньги: показываем вместе.
  const start = Object.fromEntries(info.accounts.map((a) => [a.account, Number(a.amount) + Number(a.inside)]));
  const [values, setValues] = useState(() => Object.fromEntries(
    info.accounts.map((a) => [a.account, start[a.account] ? String(start[a.account]) : ""])));
  const [err, setErr] = useState({});
  const [busy, setBusy] = useState(false);
  const total = info.accounts.reduce((s, a) => s + (parseNumber(values[a.account] || "0") || 0), 0);

  async function send(accounts) {
    setBusy(true);
    try {
      await api.post("/finance/opening-cash/", { accounts }, { params: period });
      toast(t("common.saved"));
      onSaved();
      onClose();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }
  function save() {
    const bad = {}, accounts = {};
    info.accounts.forEach(({ account }) => {
      const value = values[account].trim() === "" ? 0 : parseNumber(values[account]);
      if (value === null || value < 0) bad[account] = t("fin3.openingBad");
      else if (value !== start[account] || info.accounts.some((a) => a.account === account && Number(a.inside))) accounts[account] = String(value);
    });
    setErr(bad);
    if (Object.keys(bad).length) return undefined;
    return Object.keys(accounts).length ? send(accounts) : onClose();
  }

  return (
    <Modal
      title={t("fin3.openingTitle", { date: formatDate(period.date_from) })}
      onClose={onClose}
      footer={(
        <>
          {info.typed && (
            <button type="button" className="ghost" disabled={busy}
              onClick={() => send(Object.fromEntries(info.accounts.filter((a) => a.typed).map((a) => [a.account, null])))}>
              {t("fin3.openingReset")}
            </button>
          )}
          <button type="button" className="secondary" onClick={onClose}>{t("common.cancel")}</button>
          <button type="button" disabled={busy} onClick={save}>{t("common.save")}</button>
        </>
      )}
    >
      <div className="op-grid">
        {info.accounts.map((a, i) => (
          <Field key={a.account} label={a.account === "CASH" ? t("fin3.cashShort") : t("fin3.bankShort")} error={err[a.account]}
            hint={info.has_history ? t("fin3.openingCarried", { sum: som(a.carried) }) : undefined}>
            <input type="text" inputMode="decimal" autoFocus={i === 0} placeholder="0" value={values[a.account]}
              onChange={(e) => { setValues({ ...values, [a.account]: e.target.value }); setErr({}); }} />
          </Field>
        ))}
      </div>
      <div className="crow mat-result"><strong>{t("fin3.total")}</strong><strong>{som(total)}</strong></div>
      <p className={info.has_history ? "fin-alert" : "fin-info"} style={{ marginTop: 12 }}>
        {info.has_history ? t("fin3.openingOverride", { date: formatDate(info.as_of) }) : t("fin3.openingFirst")}
      </p>
    </Modal>
  );
}
