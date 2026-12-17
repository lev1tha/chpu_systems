import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useIdempotency } from "../../utils/idempotency.js";
import ClientPicker from "../ClientPicker.jsx";
import ExpenseKindFormModal from "../ExpenseKindFormModal.jsx";
import Field, { focusFirstInvalid } from "../Field.jsx";
import Modal from "../Modal.jsx";
import OptionPicker from "../OptionPicker.jsx";
import { useUI } from "../UIProvider.jsx";
import Impact from "./Impact.jsx";
import { Segmented, som, today } from "./common.jsx";
import { sectionName, sectionOf, SECTIONS } from "./sections.js";

// Человек говорит «на что» и «сколько». Тип операции (и куда она ляжет в трёх
// отчётах) система берёт из статьи: оборудование — инвестиция, «Дивиденды» —
// раздел прибыли, остальное — расход. Выбирать тип руками не нужно.
export const OP_TYPES = {
  EXPENSE: { source: "expense" },
  INVESTMENT: { source: "expense" },
  DIVIDEND: { source: "cash", article: "DIVIDEND", kind: "OUT" },
  WITHDRAWAL: { source: "cash", article: "OWNER_OUT", kind: "OUT" },
  OWNER_IN: { source: "cash", article: "DEPOSIT", kind: "IN" },
  LOAN_IN: { source: "cash", article: "LOAN_IN", kind: "IN" },
  LOAN_OUT: { source: "cash", article: "LOAN_OUT", kind: "OUT" },
  // Аванс принимает карточка клиента: у него своя запись, по ней его и зачтут.
  ADVANCE: { source: "cash", article: "ADVANCE", kind: "IN" },
  DIVIDEND_IN: { source: "cash", article: "DIVIDEND_IN", kind: "IN" },
  INVESTOR_IN: { source: "cash", article: "INVESTOR_IN", kind: "IN" },
  INVESTOR_OUT: { source: "cash", article: "INVESTOR_OUT", kind: "OUT" },
};

// Статьи, которых нет среди видов расхода: это движение денег, а не трата цеха.
const OWNER_TYPES = ["DIVIDEND", "WITHDRAWAL"];
const OTHER_TYPES = ["LOAN_OUT", "INVESTOR_OUT"];
const IN_TYPES = ["ADVANCE", "LOAN_IN", "DIVIDEND_IN", "OWNER_IN", "INVESTOR_IN"];
// Под «Подробнее» у них ничего нет: всё уже на виду.
const PLAIN = ["ADVANCE", "OWNER_IN", "INVESTOR_IN", "INVESTOR_OUT"];
const NOTES = ["ADVANCE", "LOAN_OUT", "INVESTMENT_DEBT"];
const articleOf = (row) => (OP_TYPES[row.type].source === "expense" ? `k:${row.kind}` : `t:${row.type}`);

const blank = (preset) => ({
  type: "EXPENSE", kind: "", name: "", amount: "", date: today(), account: "CASH", note: "",
  month: "", life: "", mode: "PAID", counterparty: "", period_from: "", period_to: "", participant: "",
  client: "", debt: 0, offset: true,
  ...preset,
});

/** `op` — запись из журнала операций: окно открывается на правку.
 *  `preset.incoming` — «+ Приход»: вместо статей расхода — откуда деньги. */
export default function OperationModal({ op, preset, kinds, threshold, readOnly: viewer, onKindsChanged, onClose, onSaved }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const idem = useIdempotency();
  const isAdvance = (op?.type || "") === "ADVANCE";
  // Принятый аванс не правят: его зачитывают или отменяют в карточке клиента.
  const readOnly = viewer || isAdvance;
  const [f, setF] = useState(() => (op
    ? blank({
        type: op.type, kind: op.kind || "", name: op.source === "expense" ? op.name || "" : "",
        amount: String(Math.abs(Number(op.amount))), date: op.date, account: op.account || "CASH", note: op.note || "",
        month: op.period || "", life: op.useful_life_months || "", mode: op.cashless ? "CARD" : "PAID",
        counterparty: op.counterparty || "", period_from: op.period_from || "", period_to: op.period_to || "",
        participant: op.participant || "",
      })
    : blank(preset)));
  const [err, setErr] = useState({});
  const [busy, setBusy] = useState(false);
  const [available, setAvailable] = useState(null);
  const [people, setPeople] = useState(null);
  const [newKind, setNewKind] = useState(null);      // {name} — заводим новую статью
  // Правка показывает всё, что записано; новому хватает статьи, суммы и счёта.
  const [more, setMore] = useState(!!op);
  const [picked, setPicked] = useState(!!(op || preset?.type));
  const [recent, setRecent] = useState([]);
  const set = (patch) => { setF((x) => ({ ...x, ...patch })); setErr({}); };

  const spec = OP_TYPES[f.type];
  const isExpense = spec.source === "expense";
  const incoming = !!preset?.incoming || IN_TYPES.includes(f.type);
  const kindRow = kinds.find((k) => String(k.id) === String(f.kind));
  const isInvest = f.type === "INVESTMENT";
  const isInvestor = f.type === "INVESTOR_IN" || f.type === "INVESTOR_OUT";

  // Частые статьи и счёт прошлого раза — из последних записей, а не из настроек.
  useEffect(() => {
    if (op || preset?.incoming) return;
    const from = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
    api.get("/finance/operations/", { params: { date_from: from, date_to: today() } })
      .then((res) => setRecent(res.data.rows.filter((x) => Number(x.amount) < 0 && !x.cashless))).catch(() => {});
  }, [op, preset?.incoming]);

  useEffect(() => {
    if (f.type === "DIVIDEND" && !available) {
      api.get("/finance/available-profit/").then((r) => setAvailable(r.data)).catch(() => {});
    }
    if (isInvestor && !people) {
      api.get("/finance/participants/").then((r) => setPeople(r.data)).catch(() => setPeople([]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f.type]);

  // Закуп материала считается сам по приходам, списание долга — из чека.
  const options = kinds.filter((k) =>
    (String(k.id) === String(f.kind)) ||
    (!k.is_archived && k.code !== "MATERIAL_PURCHASE" && k.moves_cash && (!op || (k.role === "CAPEX") === isInvest)));
  const article = !picked ? "" : isExpense ? (f.kind && `k:${f.kind}`) : `t:${f.type}`;
  const counts = {};
  recent.forEach((x) => { counts[articleOf(x)] = (counts[articleOf(x)] || 0) + 1; });
  const label = (key) => (key[0] === "t" ? t(`fin3.op.${key.slice(2)}`) : options.find((k) => String(k.id) === key.slice(2))?.name);
  const frequent = Object.keys(counts).filter(label).sort((x, y) => counts[y] - counts[x]);
  const chips = incoming ? IN_TYPES.map((k) => `t:${k}`) : [...new Set([...frequent, ...options.map((k) => `k:${k.id}`)])].slice(0, 5);

  function pick(key, fresh) {
    const kind = key[0] === "k" ? fresh || kinds.find((k) => String(k.id) === key.slice(2)) : null;
    const before = recent.find((x) => articleOf(x) === key);
    setPicked(true);
    return set({
      type: kind ? (kind.role === "CAPEX" ? "INVESTMENT" : "EXPENSE") : key.slice(2),
      kind: kind ? String(kind.id) : "", mode: "PAID",
      // Комментарий у траты и у кассовой записи в разных полях — при смене статьи переносим.
      name: kind ? f.name || f.note : "", note: kind ? "" : f.note || f.name,
      ...(before?.account ? { account: before.account } : {}),
      ...(key !== "t:ADVANCE" && !["CASH", "BANK"].includes(f.account) ? { account: "BANK" } : {}),
      ...(key === "t:ADVANCE" && f.account === "BANK" ? { account: "MBANK" } : {}),
    });
  }
  const investors = (people || []).filter((p) => !p.is_owner && (!p.is_archived || String(p.id) === String(f.participant)));
  // Инвестор один — выбирать не из кого.
  const onlyInvestor = isInvestor && !op && !f.participant && investors.length === 1 ? investors[0] : null;
  useEffect(() => {
    if (onlyInvestor) set({ participant: String(onlyInvestor.id) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlyInvestor?.id]);
  const investor = investors.find((p) => String(p.id) === String(f.participant));

  async function save(flags = {}) {
    const bad = {};
    if (!(Number(f.amount) > 0)) bad.amount = t("fin3.needAmount");
    if (!picked || (isExpense && !f.kind)) bad.kind = t("fin3.needKind");
    if (f.type === "ADVANCE" && !f.client) bad.client = t("fin3.needClient");
    if (isInvestor && !f.participant) bad.participant = t("fin3.needInvestor");
    if (Object.keys(bad).length) {
      setErr(bad);
      return focusFirstInvalid();
    }
    if (f.type === "ADVANCE") return saveAdvance();
    setBusy(true);
    const url = isExpense ? "/finance/expense-entries/" : "/finance/cash/";
    const body = isExpense
      ? {
          kind: Number(f.kind), name: f.name, amount: f.amount, spent_at: f.date, note: f.note, account: f.account,
          ...(f.month !== (op?.period || "") ? { period: f.month || null } : {}),
          ...(isInvest && f.life ? { useful_life_months: Number(f.life) } : {}),
          ...(!op && isInvest && f.mode === "DEBT" ? { is_cashless: true } : {}),
          ...(!op && isInvest && f.mode === "OPENING" ? { is_opening: true } : {}),
        }
      : {
          kind: spec.kind, article: spec.article, amount: f.amount, happened_on: f.date, account: f.account, note: f.note,
          counterparty: isInvestor ? "" : f.counterparty,
          ...(f.type === "DIVIDEND" ? { period_from: f.period_from || null, period_to: f.period_to || null } : {}),
          ...(isInvestor ? { participant: Number(f.participant) } : {}),
        };
    try {
      await (op ? api.patch(`${url}${op.id}/`, { ...body, ...flags }) : api.post(url, { ...body, ...flags }));
      toast(t("common.saved"));
      onSaved();
      onClose();
    } catch (e) {
      const data = e.response?.data || {};
      // Сервер переспрашивает: такая трата уже есть, денег на счёте не хватает,
      // инвестору платят вперёд. Это вопросы, а не запреты.
      const ask = ["confirm_duplicate", "confirm_negative", "confirm_overpay"].find((k) => data[k] && !flags[k]);
      if (ask) {
        setBusy(false);
        if (await confirm(String([].concat(data[ask]).join(" ")))) return save({ ...flags, [ask]: true });
        return;
      }
      if (data.amount) setErr({ amount: String([].concat(data.amount).join(" ")) });
      else toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }

  async function saveAdvance() {
    setBusy(true);
    const body = { amount: f.amount, method: f.account, paid_on: f.date, note: f.note, offset_debt: f.debt > 0 && f.offset };
    try {
      const { data } = await api.post(`/clients/clients/${f.client}/advances/`, body, {
        headers: { "Idempotency-Key": idem.keyFor(JSON.stringify([f.client, body])) },
      });
      idem.done();
      toast(Number(data.to_debt) > 0
        ? t("clients.advanceOffsetDone", { sum: som(data.accepted), debt: som(data.to_debt), advance: som(data.advance?.amount || 0) })
        : t("clients.advanceDone", { sum: som(data.amount) }));
      onSaved();
      onClose();
    } catch (e) {
      idem.failed(e);
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!(await confirm(t("fin3.deleteConfirm", { sum: som(f.amount) })))) return;
    setBusy(true);
    try {
      await api.delete(`${isExpense ? "/finance/expense-entries/" : "/finance/cash/"}${op.id}/`);
      toast(t("fin3.deleted"));
      onSaved();
      onClose();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
  }

  const accountField = !(isInvest && f.mode !== "PAID") && (
    <Field label={spec.kind === "IN" ? t("fin3.whereTo") : t("fin3.whereFromAcc")}>
      <select value={f.account} disabled={readOnly} onChange={(e) => set({ account: e.target.value })}>
        <option value="CASH">{t("suppliersDebt.cash")}</option>
        <option value="BANK">{t("suppliersDebt.bank")}</option>
      </select>
    </Field>
  );

  // Чаще вносимые — выше, остальные в порядке справочника.
  const byUse = (list) => [...list].sort((x, y) => (counts[`k:${y.id}`] || 0) - (counts[`k:${x.id}`] || 0));
  const kindOption = (k) => ({ value: `k:${k.id}`, label: k.name });
  const articleGroups = [
    ...SECTIONS.map(({ block }) => ({ label: sectionName(t, block), options: byUse(options.filter((k) => sectionOf(k) === block)).map(kindOption) })),
    ...(op ? [] : [["grpOwner", OWNER_TYPES], ["grpOther", OTHER_TYPES]].map(([g, list]) => (
      { label: t(`fin3.${g}`), options: list.map((k) => ({ value: `t:${k}`, label: t(`fin3.op.${k}`) })) }))),
  ];
  const creating = readOnly ? {} : {
    onCreate: (name) => setNewKind({ name }),
    createLabel: (name) => (name ? t("fin3.addArticleNamed", { name }) : t("fin3.addArticle")),
  };
  const investorField = isInvestor && (
            <div className="full">
              <Field label={t("fin3.investor")} required error={err.participant}
                hint={investor && f.type === "INVESTOR_OUT" && investor.totals ? t("fin3.investorLeft", { sum: som(investor.totals.left) }) : undefined}>
                <select value={f.participant} disabled={readOnly} onChange={(e) => set({ participant: e.target.value })}>
                  <option value="">{people && !investors.length ? t("fin3.noInvestors") : t("fin3.chooseInvestor")}</option>
                  {investors.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
            </div>
          );
  const clientField = f.type === "ADVANCE" && !op && (
    <>
      <Field label={t("fin3.client")} required error={err.client}>
        <ClientPicker value={f.client} onChange={(id, c) => set({ client: id || "", debt: Number(c?.debt) || 0 })} />
      </Field>
      {f.debt > 0 && (
        <label className="fin-check">
          <input type="checkbox" checked={f.offset} onChange={(e) => set({ offset: e.target.checked })} />
          <span>
            <strong>{t("clients.advanceOffset", { debt: som(f.debt) })}</strong>
            <small className="muted">{f.offset ? t("clients.advanceOffsetHint") : t("clients.advanceOffsetOff")}</small>
          </span>
        </label>
      )}
    </>
  );
  // Чем операция станет в отчётах. Покупка дешевле порога — обычный расход.
  const capital = op ? !!op.useful_life_months : !(Number(f.amount) < Number(threshold || 0));
  const rule = !picked ? null
    : f.type === "INVESTMENT"
      ? op?.asset ? "INSTALMENT" : !capital ? "EXPENSE"
        : f.mode === "OPENING" || op?.is_opening ? "INVESTMENT_OPENING" : f.mode === "PAID" ? "INVESTMENT" : "INVESTMENT_DEBT"
      : f.type === "EXPENSE" ? (["TAX", "INTEREST"].includes(kindRow?.role) ? kindRow.role : "EXPENSE")
        // Деньги клиента с долгом сначала гасят долг: авансом станет только остаток.
        : f.type === "ADVANCE" && f.debt > 0 && f.offset && !(Number(f.amount) > f.debt) ? null : f.type;
  const impactSum = f.type === "ADVANCE" && f.debt > 0 && f.offset ? Number(f.amount) - f.debt : f.amount;
  const commentField = (
          <div className="full">
            <Field label={t("fin3.comment")}>
              <input maxLength={255} value={isExpense ? f.name : f.note} disabled={readOnly}
                placeholder={t(`fin3.commentFor.${["INVESTMENT", "WITHDRAWAL", "DIVIDEND"].includes(f.type) ? f.type : "EXPENSE"}`)}
                onChange={(e) => set(isExpense ? { name: e.target.value } : { note: e.target.value })} />
            </Field>
          </div>
  );

  return (
    <>
      <Modal
        title={op ? t(`fin3.op.${f.type}`) : t(incoming ? "fin3.newIncome" : "fin3.newExpense")}
        onClose={onClose}
        footer={readOnly ? <button type="button" onClick={onClose}>{t("common.close")}</button> : (
          <>
            {op && <button className="ghost row-danger" disabled={busy} onClick={remove}>{t("common.delete")}</button>}
            {op && <button className="secondary" onClick={onClose}>{t("common.cancel")}</button>}
            <button className={op ? "" : "op-save"} disabled={busy} onClick={() => save()}>{op ? t("common.save") : t("fin3.record")}</button>
          </>
        )}
      >
        {/* Новая запись: сумма, на что, комментарий. Остальное уже заполнено. */}
        {!op && (
          <div className="op-quick">
            <Field label={t("fin3.howMuch")} error={err.amount}>
              <input className="op-sum" autoFocus type="number" inputMode="decimal" step="any" min="0" placeholder="0" value={f.amount} onChange={(e) => set({ amount: e.target.value })} />
            </Field>
            <div className={`field${err.kind ? " has-error" : ""}`}>
              <span className="op-label">{t(incoming ? "fin3.moneyFrom" : "fin3.onWhat")}</span>
              <div className="op-pills" role="group" aria-label={t("fin3.onWhat")}>
                {chips.map((k) => (
                  <button key={k} type="button" aria-pressed={article === k} className={article === k ? "on" : ""} onClick={() => pick(k)}>{label(k)}</button>
                ))}
              </div>
              {!incoming && (
                <OptionPicker className={`op-other${article && !chips.includes(article) ? " on" : ""}`} aria-label={t("fin3.otherArticle")} aria-invalid={err.kind ? true : undefined}
                  value={chips.includes(article) ? "" : article} groups={articleGroups} placeholder={t("fin3.findArticle")} onChange={pick} {...creating} />
              )}
              {err.kind && <p className="field-error" role="alert">{err.kind}</p>}
            </div>
            {investorField}
            {clientField}
            {commentField}
            <div className="op-line">
              <label className="op-date">
                <span>{t("fin3.payDate")}</span>
                <input type="date" max={today()} value={f.date} onChange={(e) => set({ date: e.target.value })} />
              </label>
              {!(isInvest && f.mode !== "PAID") && (
                <Segmented label={t(incoming ? "fin3.whereTo" : "fin3.whereFromAcc")} value={f.account} onChange={(v) => set({ account: v })}
                  options={f.type === "ADVANCE"
                    ? [{ key: "CASH", label: t("fin3.cashShort") }, { key: "MBANK", label: "MBank" }, { key: "DEMIRBANK", label: "DemirBank" }]
                    : [{ key: "CASH", label: t("fin3.cashShort") }, { key: "BANK", label: t("fin3.bankShort") }]} />
              )}
              {!more && picked && !PLAIN.includes(f.type) && <button type="button" className="ghost fin-more" onClick={() => setMore(true)}>{t("fin3.todayMore")}</button>}
            </div>
          </div>
        )}
        {(op || more) && (
        <div className="op-grid">
          {op && isExpense && (
            <div className="full">
              <Field label={t("fin3.onWhat")} required error={err.kind}>
                <OptionPicker value={article} disabled={readOnly} groups={articleGroups} placeholder={t("fin3.chooseArticle")} onChange={pick} {...creating} />
              </Field>
            </div>
          )}
          {op && investorField}
          {op && (
            <Field label={t("fin3.amountSom")} required error={err.amount}>
              <input type="number" inputMode="decimal" step="any" min="0" value={f.amount} disabled={readOnly} onChange={(e) => set({ amount: e.target.value })} />
            </Field>
          )}
          {op && accountField}
          {op && (
            <Field label={t("fin3.payDate")}>
              <input type="date" value={f.date} disabled={readOnly} onChange={(e) => set({ date: e.target.value })} />
            </Field>
          )}
          {isInvest && !op && more && (
            <Field label={t("fin3.howBought")}>
              <select value={f.mode} onChange={(e) => set({ mode: e.target.value })}>
                <option value="PAID">{t("fin3.modePaid")}</option>
                <option value="DEBT">{t("fin3.modeDebt")}</option>
                <option value="OPENING">{t("fin3.modeOpening")}</option>
              </select>
            </Field>
          )}
          {f.type === "DIVIDEND" && more && (
            <>
              <Field label={t("fin3.periodFrom")}>
                <input type="date" value={f.period_from} disabled={readOnly} onChange={(e) => set({ period_from: e.target.value })} />
              </Field>
              <Field label={t("fin3.periodTo")}>
                <input type="date" value={f.period_to} disabled={readOnly} onChange={(e) => set({ period_to: e.target.value })} />
              </Field>
            </>
          )}
          {isInvest && more && (
            <Field label={t("fin3.life")} hint={t("fin3.lifeHint")}>
              <input type="number" inputMode="numeric" min="1" value={f.life} disabled={readOnly} placeholder="60" onChange={(e) => set({ life: e.target.value })} />
            </Field>
          )}
          {op && commentField}
          {!isExpense && !PLAIN.includes(f.type) && more && (
            <Field label={f.type === "DIVIDEND_IN" ? t("fin3.payer") : f.type.startsWith("LOAN") ? t("fin3.lender") : t("fin3.receiver")}>
              <input value={f.counterparty} disabled={readOnly} placeholder={t("fin3.optional")} onChange={(e) => set({ counterparty: e.target.value })} />
            </Field>
          )}
          {f.type === "EXPENSE" && more && (
            <Field label={t("fin3.forMonth")} hint={t("fin3.forMonthHint")}>
              <input type="month" value={f.month} disabled={readOnly} onChange={(e) => set({ month: e.target.value })} />
            </Field>
          )}
          {/* Вторая заметка бывает у старых записей — показываем, чтобы не потерять. */}
          {isExpense && op?.note && (
            <div className="full">
              <Field label={t("cash.note")}>
                <input value={f.note} disabled={readOnly} onChange={(e) => set({ note: e.target.value })} />
              </Field>
            </div>
          )}
        </div>
        )}
        {f.type === "DIVIDEND" && available && (
          <p className="fin-info">
            {t("fin3.availableNow", { sum: som(available.available) })}
            {!op && Number(f.amount) > Number(available.available) && (
              <> <button type="button" className="ghost fin-more" onClick={() => pick("t:WITHDRAWAL")}>{t("fin3.asWithdrawal")}</button></>
            )}
          </p>
        )}
        <Impact rule={rule} amount={impactSum} date={f.date} month={f.type === "EXPENSE" ? f.month : ""} life={f.life} />
        {NOTES.includes(rule) && <p className="fin-lands">{t(`fin3.lands.${rule}`)}</p>}
      </Modal>
      {newKind && (
        <ExpenseKindFormModal
          name={newKind.name}
          block={isInvest ? "INVESTMENT" : "VARIABLE"}
          onClose={() => setNewKind(null)}
          onSaved={(k) => { onKindsChanged(); if (k?.id) pick(`k:${k.id}`, k); }}
        />
      )}
    </>
  );
}
