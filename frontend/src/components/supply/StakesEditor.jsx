import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { num, Segmented } from "../finance/common.jsx";
import { InvestorForm } from "../finance/Investors.jsx";

export const emptyStakes = () => ({ mode: "ALL", common: [], lines: {} });

const cents = (n) => Math.round(n * 100) / 100;
// Вписали процент — держим процент: добавили строку или карго, сумма пересчитается.
const amountOf = (r, whole) => (r.percent ? cents((whole * Number(r.percent)) / 100) : Number(r.amount) || 0);
const sum = (rows, whole) => (rows || []).reduce((s, r) => s + amountOf(r, whole), 0);
const commonOf = (value, total, lines) => Math.max(0, total - lines.filter((l) => value.lines[l.key]).reduce((s, l) => s + l.cost, 0));

/** Значение редактора → список для сервера. `lineRef` — как назвать строку. */
export function stakesPayload(value, owner, lineRef, total, lines) {
  if (!value) return [];
  const item = (r, whole) => ({
    participant: Number(r.participant), amount: amountOf(r, whole), ...(r.account ? { deposit_account: r.account } : {}),
  });
  const common = commonOf(value, total, lines);
  const out = common > 0 ? value.common.map((r) => item(r, common)) : [];
  for (const l of lines) {
    const rows = value.lines[l.key];
    if (!rows) continue;
    // Строка без инвесторов — целиком собственника: это тоже её доли.
    if (!rows.length) out.push({ participant: owner, amount: 0, ...lineRef(l.key) });
    rows.forEach((r) => out.push({ ...item(r, l.cost), ...lineRef(l.key) }));
  }
  return out;
}

/** Ключ ошибки или null: «есть инвестор», а имя или сумма не вписаны. */
export function stakesProblem(value, total, lines) {
  if (!value) return null;
  const scopes = [[value.common, commonOf(value, total, lines)],
    ...lines.filter((l) => value.lines[l.key]).map((l) => [value.lines[l.key], l.cost])].filter(([, whole]) => whole > 0);
  const rows = scopes.flatMap(([list, whole]) => list.map((r) => ({ ...r, value: amountOf(r, whole) })));
  if (!rows.length || rows.some((r) => !r.participant || !(r.value > 0))) return "cargo.fillInvestor";
  if (scopes.some(([list, whole]) => sum(list, whole) > whole + 0.01)) return "cargo.overInvested";
  return null;
}

/** Доли с сервера → значение редактора. Суммы растягиваем до нынешней
 *  стоимости: карго пришло позже, а проценты остались. */
export function stakesValue(supply) {
  if (!(supply.stakes || []).length) return null;
  const value = emptyStakes();
  const scopes = {};
  (supply.stakes || []).forEach((s) => { (scopes[s.line ?? "all"] ||= []).push(s); });
  const ownTotal = supply.lines.filter((l) => scopes[l.id]).reduce((s, l) => s + Number(l.full_cost), 0);
  for (const [key, rows] of Object.entries(scopes)) {
    const whole = key === "all" ? Number(supply.landed_total) - ownTotal : Number(supply.lines.find((l) => String(l.id) === key)?.full_cost || 0);
    const entered = sum(rows, whole);
    const mine = rows.filter((r) => !r.is_owner).map((r) => ({
      participant: r.participant, amount: String(cents(entered ? (Number(r.amount) * whole) / entered : 0)), account: "",
    }));
    if (key === "all") value.common = mine;
    else { value.mode = "LINES"; value.lines[key] = mine; }
  }
  return value;
}

const freeMoney = (people, id) => {
  const t = people.find((p) => String(p.id) === String(id))?.totals;
  return t ? Math.max(0, Number(t.paid_in) - Number(t.invested)) : 0;
};
const blankRow = (people) => {
  const only = people.filter((p) => !p.is_owner && !p.is_archived);
  return { participant: only.length === 1 ? String(only[0].id) : "", amount: "", percent: "", account: "" };
};

// Одна строка — имя, сумма, процент. Вписать можно любое из двух: второе
// считается от стоимости накладной вместе с карго.
function Rows({ rows, whole, people, details, onChange, onNew }) {
  const { t } = useTranslation();
  const rest = whole - sum(rows, whole);
  const pct = (v) => (whole > 0 && Number(v) > 0 ? Math.round((Number(v) * 1000) / whole) / 10 : "");
  const patch = (i, p) => onChange(rows.map((r, idx) => (idx === i ? { ...r, ...p } : r)));
  return (
    <div className="stake-rows">
      {rows.map((r, i) => (
        <div className="stake-row" key={i}>
          <select aria-label={t("fin3.investor")} value={r.participant}
            onChange={(e) => {
              if (e.target.value === "__new") return onNew(i);
              // Внёс деньги и ещё не вложил — подставляем их, не больше остатка прихода.
              const free = r.amount || r.percent ? 0 : Math.min(freeMoney(people, e.target.value), rest);
              return patch(i, { participant: e.target.value, ...(free > 0 ? { amount: String(cents(free)) } : {}) });
            }}>
            <option value="">{t("cargo.who")}</option>
            {people.filter((p) => !p.is_owner && (!p.is_archived || String(p.id) === String(r.participant))).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            <option value="__new">+ {t("investors.add")}</option>
          </select>
          <label className="stake-unit">
            <input type="number" inputMode="decimal" step="any" min="0" aria-label={t("cargo.invested")} placeholder={t("cargo.sumPh")}
              value={r.percent ? amountOf(r, whole) : r.amount} onChange={(e) => patch(i, { amount: e.target.value, percent: "" })} />
            <span>сом</span>
          </label>
          <label className="stake-unit">
            <input type="number" inputMode="decimal" step="any" min="0" max="100" aria-label={t("cargo.percent")} placeholder="80"
              value={r.percent || pct(r.amount)}
              onChange={(e) => patch(i, { percent: e.target.value, amount: "" })} />
            <span>%</span>
          </label>
          <button type="button" className="ghost" aria-label={t("common.delete")} onClick={() => onChange(rows.filter((_, idx) => idx !== i))}>×</button>
          {details && (
            <select className="stake-deposit" aria-label={t("cargo.deposit")} value={r.account} onChange={(e) => patch(i, { account: e.target.value })}>
              <option value="">{t("cargo.depositNone")}</option>
              <option value="CASH">{t("cargo.depositCash")}</option>
              <option value="BANK">{t("cargo.depositBank")}</option>
            </select>
          )}
        </div>
      ))}
      <div className="stake-owner">
        {rest < -0.005
          ? <strong style={{ color: "var(--danger-ink)" }}>{t("cargo.tooMuch", { sum: num(cents(-rest)) })}</strong>
          : <span>{t("cargo.mine", { sum: num(cents(rest)), percent: num(whole > 0 ? Math.round((rest * 1000) / whole) / 10 : 0) })}</span>}
        <button type="button" className="ghost" onClick={() => onChange([...rows, blankRow(rows.length ? [] : people)])}>+ {t(rows.length ? "cargo.oneMore" : "cargo.addMember")}</button>
      </div>
    </div>
  );
}

// «Чьи деньги?» — «Только мои» (value = null) или «Есть инвестор». Доли по
// строкам и взнос деньгами спрятаны под «Подробнее»: нужны редко.
// `lines` — [{key, label, cost}], стоимость вместе с карго.
export default function StakesEditor({ value, onChange, total, lines, compact, chosen, onChoose }) {
  const { t } = useTranslation();
  const [people, setPeople] = useState([]);
  const [creating, setCreating] = useState(null);
  const [details, setDetails] = useState(value?.mode === "LINES");
  const load = () => api.get("/finance/participants/").then((r) => setPeople(r.data)).catch(() => {});
  useEffect(() => { load(); }, []);

  const commonWhole = value ? commonOf(value, total, lines) : total;
  const setLine = (key, rows) => {
    const next = { ...value.lines };
    if (rows) next[key] = rows; else delete next[key];
    onChange({ ...value, lines: next, mode: Object.keys(next).length ? "LINES" : "ALL" });
  };

  const open = () => onChange({ ...emptyStakes(), common: [blankRow(people)] });
  // Новая накладная: пока инвестора нет — одна кнопка, а не вопрос.
  if (compact && !value) return <button type="button" className="pill" onClick={open}>+ {t("fin3.investor")}</button>;

  return (
    <div className={compact ? "sup-sec" : undefined}>
      {compact ? (
        <div className="sup-sec-head">
          <strong>{t("cargo.whoseMoney")}</strong>
          <button type="button" className="ghost" onClick={() => onChange(null)}>{t("cargo.onlyMine")}</button>
        </div>
      ) : (
        <div className="row" style={{ margin: 0, gap: 12, flexWrap: "wrap", alignItems: "center" }}>
          <h3 style={{ margin: 0 }}>{t("cargo.whoseMoney")}</h3>
          <Segmented label={t("cargo.whoseMoney")} value={chosen === null ? "" : value ? "INV" : "OWN"}
            onChange={(v) => { onChoose?.(v); if (v === "OWN") onChange(null); else if (!value) open(); }}
            options={[{ key: "OWN", label: t("cargo.onlyMine") }, { key: "INV", label: t("cargo.hasInvestor") }]} />
        </div>
      )}
      {value && !(total > 0) && <p className="muted" style={{ fontSize: 13, margin: "10px 0 0" }}>{t("cargo.sumsFirst")}</p>}
      {value && total > 0 && (
        <div style={{ marginTop: 12 }}>
          {commonWhole > 0 && (
            <Rows rows={value.common} whole={commonWhole} people={people} details={details} onNew={(i) => setCreating({ i })}
              onChange={(common) => onChange({ ...value, common })} />
          )}
          {details && lines.length > 1 && lines.map((l) => (
            <div key={l.key} className="stake-line">
              <div className="crow">
                <span className="k"><strong>{l.label}</strong> · {num(cents(l.cost))} сом</span>
                <select value={value.lines[l.key] ? "OWN" : "COMMON"} aria-label={l.label} style={{ width: 200 }}
                  onChange={(e) => setLine(l.key, e.target.value === "OWN" ? [] : null)}>
                  <option value="COMMON">{t("cargo.likeSupply")}</option>
                  <option value="OWN">{t("cargo.ownShares")}</option>
                </select>
              </div>
              {value.lines[l.key] && (
                <Rows rows={value.lines[l.key]} whole={l.cost} people={people} details={details} onNew={(i) => setCreating({ i, key: l.key })}
                  onChange={(rows) => setLine(l.key, rows)} />
              )}
            </div>
          ))}
          {!details && <button type="button" className="ghost fin-more" onClick={() => setDetails(true)}>{t("cargo.stakesMore")}</button>}
        </div>
      )}
      {creating && (
        <InvestorForm
          onClose={() => setCreating(null)}
          onSaved={(p) => {
            load();
            const put = (rows) => rows.map((r, i) => (i === creating.i ? { ...r, participant: String(p.id) } : r));
            if (creating.key != null) setLine(creating.key, put(value.lines[creating.key]));
            else onChange({ ...value, common: put(value.common) });
          }}
        />
      )}
    </div>
  );
}
