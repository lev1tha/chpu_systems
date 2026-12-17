import { useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { formatDate } from "../../utils/format.js";
import AssetPayrollSettings from "../AssetPayrollSettings.jsx";
import ExpenseKindFormModal from "../ExpenseKindFormModal.jsx";
import ExpenseKindModal from "../ExpenseKindModal.jsx";
import Field from "../Field.jsx";
import Icon from "../Icon.jsx";
import RecurringExpenses from "../RecurringExpenses.jsx";
import { useUI } from "../UIProvider.jsx";
import Investors from "./Investors.jsx";
import TaxSettings, { pct, rateAt, useTaxRates } from "./TaxSettings.jsx";
import { monthCode, som, today } from "./common.jsx";

const BLOCKS = [["MATERIALS", "blockMaterials"], ["FIXED", "blockFixed"], ["VARIABLE", "blockVariable"], ["INVESTMENT", "blockInvestment"], ["BELOW", "blockBelow"]];

// Строка настроек: название и что стоит сейчас; содержимое — по нажатию.
function SetRow({ title, value, open, children }) {
  return (
    <details className="set-row" open={open}>
      <summary><span>{title}</span>{value != null && <span className="muted">{value}</span>}</summary>
      <div className="set-body">{children}</div>
    </details>
  );
}

// То, что трогают редко: статьи, закрытие периода, налог, карго, инвесторы.
export default function SettingsTab({ settings, onSettings, lock, onLock, kinds, period, readOnly, revision, onOpenInvestor, onKinds, onChanged, openRow }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [rates, loadRates] = useTaxRates(revision);
  const taxNow = rateAt(rates, monthCode()).now;
  const [draft, setDraft] = useState(lock.closed_through || "");
  const [openKind, setOpenKind] = useState(null);
  const [editKind, setEditKind] = useState(null);

  function save(field, value) {
    api.patch("/finance/settings/", { [field]: value })
      .then((r) => { onSettings(r.data); toast(t("common.saved")); })
      .catch((e) => toast(apiError(e, t("common.error")), "error"));
  }
  // Закрыть период — обычное действие месяца; открыть обратно тоже можно, но
  // оба шага попадают в журнал действий.
  function saveLock(value) {
    api.patch("/finance/period/", { closed_through: value || null })
      .then((r) => {
        onLock(r.data);
        setDraft(r.data.closed_through || "");
        toast(value ? t("period.closed", { date: formatDate(value) }) : t("period.opened"));
      })
      .catch((e) => toast(apiError(e, t("common.error")), "error"));
  }
  const known = BLOCKS.map(([b]) => b);

  return (
    <div className="set-list">
      <SetRow title={t("fin3.articles")} value={kinds.filter((k) => !k.is_archived).length}>
          <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>{t("fin3.articlesHint")}</p>
          {BLOCKS.map(([block, label]) => {
            const mine = kinds.filter((k) => (k.block === block || (block === "BELOW" && !known.includes(k.block))) && !k.is_archived);
            if (!mine.length && block === "BELOW") return null;
            return (
              <details key={block} className="fin-kinds">
                <summary>{t(`finance.${label}`)} — {mine.length}</summary>
                {mine.map((k) => (
                  <button key={k.id} type="button" className="ghost kind-row" onClick={() => setOpenKind(k)}>
                    <span className="k">{k.name}</span><Icon name="chevron-right" size={14} />
                  </button>
                ))}
                {!readOnly && block !== "BELOW" && (
                  <button type="button" className="ghost" style={{ color: "var(--accent-ink)", fontWeight: 600 }} onClick={() => setEditKind({ block })}>
                    + {t("kinds.add")}
                  </button>
                )}
              </details>
            );
          })}
        
      </SetRow>
      <SetRow title={t("recurring.title")}><RecurringExpenses kinds={kinds} readOnly={readOnly} onChanged={onChanged} /></SetRow>
      <SetRow title={t("investors.title")}><Investors readOnly={readOnly} reloadKey={revision} onOpen={onOpenInvestor} /></SetRow>
      <SetRow title={t("period.title")} value={lock.closed_through ? t("period.closedThrough", { date: formatDate(lock.closed_through) }) : t("stock3.periodOpen")}>
            <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>{t("period.hint")}</p>
            {lock.closed_through ? (
              <p style={{ margin: "0 0 12px", color: "var(--accent-ink)", fontWeight: 600 }}>
                <Icon name="lock" size={15} /> {t("period.closedThrough", { date: formatDate(lock.closed_through) })}
                {lock.updated_by_name ? <span className="muted" style={{ fontWeight: 400 }}> · {lock.updated_by_name}</span> : null}
              </p>
            ) : <p className="muted" style={{ margin: "0 0 12px" }}>{t("period.open")}</p>}
            {!readOnly && (
              <div className="row" style={{ gap: 10, alignItems: "flex-end", margin: 0, flexWrap: "wrap" }}>
                <Field style={{ margin: 0, width: 190 }} label={t("period.closeThrough")}>
                  <input type="date" value={draft} max={today()} onChange={(e) => setDraft(e.target.value)} />
                </Field>
                <button onClick={() => saveLock(draft)} disabled={!draft}>{t("period.close")}</button>
                {lock.closed_through && <button className="secondary" onClick={() => saveLock(null)}>{t("period.open_")}</button>}
              </div>
            )}
          
      </SetRow>
      <SetRow title={t("taxRates.title")} value={taxNow ? pct(taxNow.rate) : rates ? "—" : null} open={openRow === "tax"}>
        <TaxSettings rates={rates} onReload={loadRates} revision={revision} readOnly={readOnly} onChanged={onChanged} />
      </SetRow>
      <SetRow title={t("assetTax.title")}><AssetPayrollSettings settings={settings} readOnly={readOnly} onSettings={onSettings} onChanged={onChanged} /></SetRow>
      <SetRow title={t("fin3.cargoDefault")} value={t(`cargo.basis_${settings.cargo_basis}`)}>
            <Field style={{ margin: 0, maxWidth: 280 }} label={t("cargo.basis")} hint={t("fin3.cargoDefaultHint")}>
              <select value={settings.cargo_basis} disabled={readOnly} onChange={(e) => save("cargo_basis", e.target.value)}>
                {["SUM", "AREA", "QTY"].map((b) => <option key={b} value={b}>{t(`cargo.basis_${b}`)}</option>)}
              </select>
            </Field>
          
      </SetRow>
      <SetRow title={t("finance.referralTitle")} value={Number(settings.referral_bonus) ? som(settings.referral_bonus) : "—"}>
            <Field style={{ margin: 0, maxWidth: 280 }} label={t("finance.referralBonus")} hint={t("finance.referralHint")}>
              <input type="number" inputMode="decimal" defaultValue={settings.referral_bonus ?? ""} disabled={readOnly}
                onBlur={(e) => Number(e.target.value || 0) !== Number(settings.referral_bonus) && save("referral_bonus", Number(e.target.value || 0))} />
            </Field>
          
      </SetRow>

      {openKind && (
        <ExpenseKindModal
          kind={openKind} period={period} settings={settings} onClose={() => setOpenKind(null)} onChanged={onChanged}
          onEditKind={(k) => { setOpenKind(null); setEditKind({ kind: k }); }}
        />
      )}
      {editKind && (
        <ExpenseKindFormModal kind={editKind.kind} block={editKind.block} onClose={() => setEditKind(null)}
          onSaved={() => { onKinds(); onChanged(); }} />
      )}
    </div>
  );
}
