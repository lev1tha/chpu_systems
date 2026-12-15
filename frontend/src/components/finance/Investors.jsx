import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { formatDate } from "../../utils/format.js";
import DataTable from "../DataTable.jsx";
import Field, { focusFirstInvalid } from "../Field.jsx";
import Modal from "../Modal.jsx";
import { useUI } from "../UIProvider.jsx";
import { num, signed, som } from "./common.jsx";

// Готовые варианты расчёта из согласованного документа: кнопка заполняет поля.
const PRESETS = {
  NET: { profit_base: "NET" },
  SHARE: {},
  CAPITAL_FIRST: { return_order: "CAPITAL_FIRST" },
  LOAN: { profit_percent: "0", guarantee_percent: "3" },
  GUARANTEE: { guarantee_percent: "2" },
  HALF: { profit_percent: "50" },
  COMMISSION: { commission_percent: "20" },
};
const CLEAN = { profit_base: "SALE", return_order: "PRO_RATA", profit_percent: "", guarantee_percent: "0", commission_percent: "0" };

export function InvestorForm({ person, onClose, onSaved }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [f, setF] = useState({
    user: person?.user || "", name: person?.name || "", phone: person?.phone || "", note: person?.note || "", payout: person?.payout || "MONTH",
    ...CLEAN, ...PRESETS.NET,
    ...(person ? {
      profit_base: person.profit_base, return_order: person.return_order, profit_percent: person.profit_percent ?? "",
      guarantee_percent: person.guarantee_percent, commission_percent: person.commission_percent,
    } : {}),
  });
  const [err, setErr] = useState("");
  // Новому хватает имени; у заведённого условия открыты сразу — за ними и пришли.
  const [more, setMore] = useState(!!person);
  const set = (patch) => setF((x) => ({ ...x, ...patch }));
  const [logins, setLogins] = useState([]);
  useEffect(() => {
    api.get("/staff/users/", { params: { role: "INVESTOR" } }).then((r) => setLogins((r.data.results || r.data).filter((u) => u.is_active))).catch(() => {});
  }, []);
  const same = (p) => Object.entries({ ...CLEAN, ...p }).every(([k, v]) =>
    k === "return_order" || k === "profit_base" ? f[k] === v : (v === "") === (f[k] === "") && Number(f[k]) === Number(v));

  async function save() {
    if (!f.name.trim()) {
      setErr(t("investors.needName"));
      return focusFirstInvalid();
    }
    const body = {
      ...f, user: f.user || null, profit_percent: f.profit_percent === "" ? null : f.profit_percent,
      guarantee_percent: f.guarantee_percent || 0, commission_percent: f.commission_percent || 0,
    };
    try {
      const { data } = await (person ? api.patch(`/finance/participants/${person.id}/`, body) : api.post("/finance/participants/", body));
      toast(t("common.saved"));
      onSaved(data);
      onClose();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    }
  }
  const percent = (key) => (
    <input type="number" inputMode="decimal" step="any" min="0" max="100" value={f[key]}
      placeholder={key === "profit_percent" ? t("investors.asInvested") : "0"} onChange={(e) => set({ [key]: e.target.value })} />
  );
  return (
    <Modal title={person ? person.name : t("investors.add")} onClose={onClose}
      footer={<><button className="secondary" onClick={onClose}>{t("common.cancel")}</button><button onClick={save}>{t("common.save")}</button></>}>
      <Field label={t("investors.name")} required error={err}><input autoFocus value={f.name} onChange={(e) => { set({ name: e.target.value }); setErr(""); }} /></Field>
      {!more && (
        <>
          <p className="fin-info">{t("investors.simpleRule")}</p>
          <button type="button" className="ghost fin-more" onClick={() => setMore(true)}>{t("investors.more")}</button>
        </>
      )}
      {more && (
        <>
          {logins.length > 0 && (
            <Field label={t("investors.login")} hint={t("investors.loginHint")}>
              <select value={f.user} onChange={(e) => set({ user: e.target.value ? Number(e.target.value) : "" })}>
                <option value="">—</option>
                {logins.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}
              </select>
            </Field>
          )}
          <Field label={t("investors.phone")}><input value={f.phone} onChange={(e) => set({ phone: e.target.value })} /></Field>
      <h3 style={{ margin: "10px 0 4px" }}>{t("investors.rule")}</h3>
      <p className="muted" style={{ fontSize: 13, margin: "0 0 8px" }}>{t("investors.ruleHint")}</p>
      <div className="op-pills" role="group" aria-label={t("investors.rule")}>
        {Object.entries(PRESETS).map(([k, p]) => (
          <button key={k} type="button" aria-pressed={same(p)} className={same(p) ? "on" : ""} onClick={() => set({ ...CLEAN, ...p, payout: k === "NET" ? "MONTH" : f.payout })}>
            {t(`investors.preset.${k}`)}
          </button>
        ))}
      </div>
      <div className="op-grid" style={{ marginTop: 12 }}>
        {f.profit_base === "NET" && <p className="fin-info full" style={{ marginTop: 0 }}>{t("investors.netRule")}</p>}
        {f.profit_base !== "NET" && <Field label={t("investors.order")}>
          <select value={f.return_order} onChange={(e) => set({ return_order: e.target.value })}>
            <option value="PRO_RATA">{t("investors.orderProRata")}</option>
            <option value="CAPITAL_FIRST">{t("investors.orderCapital")}</option>
          </select>
        </Field>}
        {f.profit_base !== "NET" && <Field label={t("investors.payout")}>
          <select value={f.payout} onChange={(e) => set({ payout: e.target.value })}>
            {["SALE", "MONTH", "END"].map((k) => <option key={k} value={k}>{t(`investors.payout_${k}`)}</option>)}
          </select>
        </Field>}
        {f.profit_base !== "NET" && (
          <>
            <Field label={t("investors.profitPercent")}>{percent("profit_percent")}</Field>
            <Field label={t("investors.guaranteePercent")}>{percent("guarantee_percent")}</Field>
            <Field label={t("investors.commissionPercent")}>{percent("commission_percent")}</Field>
          </>
        )}
        <Field label={t("cash.note")}><input value={f.note} onChange={(e) => set({ note: e.target.value })} /></Field>
      </div>
        </>
      )}
    </Modal>
  );
}

/** Карточка: вложено → вернулось → прибыль → выплачено → к выплате. */
export function InvestorCard({ id, readOnly, reloadKey, onClose, onPay, onOpenSupply, onChanged }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const [data, setData] = useState(null);
  const [editing, setEditing] = useState(false);
  function load() {
    api.get(`/finance/participants/${id}/`).then((r) => setData(r.data)).catch((e) => toast(apiError(e, t("common.error")), "error"));
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [id, reloadKey]);

  async function archive() {
    try {
      if (!data.supplies.length && !data.payments.length) {
        if (!(await confirm(t("investors.deleteConfirm", { name: data.name })))) return;
        await api.delete(`/finance/participants/${id}/`);
      } else await api.patch(`/finance/participants/${id}/`, { is_archived: !data.is_archived });
      onChanged?.();
      onClose();
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    }
  }
  if (!data) return null;
  const tt = data.totals;
  const stat = (label, value, strong) => (
    <div className="stat"><div className="label">{label}</div><div className="value" style={{ fontSize: 20, color: strong ? "var(--accent-ink)" : undefined }}>{som(value)}</div></div>
  );
  return (
    <>
      <Modal wide title={data.name} onClose={onClose}
        footer={
          <>
            {!readOnly && !data.is_owner && <button className="ghost" onClick={archive}>{data.supplies.length || data.payments.length ? t(data.is_archived ? "investors.restore" : "investors.hide") : t("common.delete")}</button>}
            {!readOnly && !data.is_owner && <button className="secondary" onClick={() => setEditing(true)}>{t("investors.editRule")}</button>}
            {!readOnly && !data.is_owner && onPay && <button onClick={() => onPay(data)}>{t("investors.pay")}</button>}
            {(readOnly || data.is_owner) && <button onClick={onClose}>{t("common.close")}</button>}
          </>
        }>
        <div className="stat-grid">
          {stat(t("investors.invested"), tt.invested)}
          {stat(t("investors.returned"), tt.returned)}
          {stat(t("investors.profit"), tt.extra)}
          {!data.is_owner && stat(t("investors.paid"), tt.paid_out)}
          {!data.is_owner && stat(t("investors.left"), tt.left, true)}
        </div>
        {!data.is_owner && Number(tt.payable) !== Number(tt.left) && (
          <p className="fin-info">{t("investors.payableNow", { sum: som(Math.max(0, Number(tt.payable))), when: t(`investors.payout_${data.payout}`) })}</p>
        )}
        {!data.is_owner && <p className="muted" style={{ fontSize: 13 }}>{t("investors.paidIn", { sum: som(tt.paid_in) })}</p>}
        <h3 style={{ margin: "16px 0 8px" }}>{t("investors.bySupplies")}</h3>
        {data.supplies.length === 0 ? <p className="muted">{t("investors.noSupplies")}</p> : (
          <div className="table-scroll">
            <table className="table plain-table">
              <thead><tr>
                <th>{t("supplies.docTitle")}</th><th className="r">{t("investors.share")}</th><th className="r">{t("investors.invested")}</th>
                <th className="r">{t("investors.returned")}</th><th className="r">{t("investors.profit")}</th><th className="r">{t("investors.due")}</th><th />
              </tr></thead>
              <tbody>
                {data.supplies.map((s) => (
                  <tr key={s.supply}>
                    <td><button type="button" className="amt" onClick={() => onOpenSupply?.(s.supply)}>{s.number || `#${s.supply}`}</button>
                      <div className="muted" style={{ fontSize: 12 }}>{formatDate(s.received_on)}{s.supplier ? ` · ${s.supplier}` : ""}</div></td>
                    <td className="r">{num(s.share)}%</td><td className="r">{num(s.invested)}</td><td className="r">{num(s.back)}</td>
                    <td className="r">{num(s.extra)}</td><td className="r"><strong>{num(s.due)}</strong></td>
                    <td className="muted">{s.sold_out ? t("investors.soldOut") : ""}
                      {Number(s.written_off) > 0 ? <div>{t("investors.writtenOff", { sum: som(s.written_off) })}</div> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.payments.length > 0 && (
          <>
            <h3 style={{ margin: "16px 0 4px" }}>{t("investors.payments")}</h3>
            {data.payments.map((p) => (
              <div className="crow" key={p.id}><span className="k">{formatDate(p.date)} · {t(`fin3.op.${p.article}`)}{p.note ? ` · ${p.note}` : ""}</span><span>{signed(p.amount)}</span></div>
            ))}
          </>
        )}
      </Modal>
      {editing && <InvestorForm person={data} onClose={() => setEditing(false)} onSaved={() => { load(); onChanged?.(); }} />}
    </>
  );
}

export default function Investors({ readOnly, reloadKey, onOpen }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState([]);
  const [adding, setAdding] = useState(false);
  const [hidden, setHidden] = useState(false);
  function load() {
    api.get("/finance/participants/").then((r) => setRows(r.data)).catch(() => {});
  }
  useEffect(load, [reloadKey]);
  const shown = rows.filter((r) => hidden || !r.is_archived);
  const columns = [
    { key: "name", label: t("investors.who"), render: (r) => <strong>{r.name}</strong> },
    { key: "invested", label: t("investors.invested"), render: (r) => num(r.totals?.invested) },
    { key: "returned", label: t("investors.returned"), render: (r) => num(r.totals?.returned) },
    { key: "extra", label: t("investors.profit"), render: (r) => num(r.totals?.extra) },
    { key: "paid_out", label: t("investors.paid"), render: (r) => (r.is_owner ? "—" : num(r.totals?.paid_out)) },
    { key: "left", label: t("investors.left"), render: (r) => (r.is_owner ? "—" : <strong style={{ color: "var(--accent-ink)" }}>{num(r.totals?.left)}</strong>) },
  ];
  return (
    <section className="card">
      <div className="row" style={{ justifyContent: "space-between", margin: 0 }}>
        <h3 style={{ margin: 0 }}>{t("investors.title")}</h3>
        {!readOnly && <button type="button" className="secondary" onClick={() => setAdding(true)}>+ {t("investors.add")}</button>}
      </div>
      <p className="muted" style={{ fontSize: 13 }}>{t("investors.hint")}</p>
      <DataTable columns={columns} rows={shown} onRowClick={(r) => onOpen(r.id)} />
      {rows.some((r) => r.is_archived) && (
        <button type="button" className="ghost" onClick={() => setHidden(!hidden)}>{t(hidden ? "investors.hideArchived" : "investors.showArchived")}</button>
      )}
      {adding && <InvestorForm onClose={() => setAdding(false)} onSaved={load} />}
    </section>
  );
}
