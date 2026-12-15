import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { formatDate } from "../../utils/format.js";
import { num, som, today } from "../finance/common.jsx";
import Icon from "../Icon.jsx";
import Modal from "../Modal.jsx";
import PaySupplierModal from "../PaySupplierModal.jsx";
import { useUI } from "../UIProvider.jsx";
import CargoFields, { cargoPayload, emptyCargo } from "./CargoFields.jsx";
import StakesEditor, { stakesPayload, stakesProblem, stakesValue } from "./StakesEditor.jsx";

export function Owners({ owners }) {
  return (
    <span className="owners">
      {owners.map((o) => <span key={o.name} className={`own-chip${o.is_owner ? "" : " inv"}`}>{o.name} {num(o.percent)}%</span>)}
    </span>
  );
}

// Деньги накладной: карго и себестоимость строк с ним, чьи деньги, расчёт с
// участниками. `onChanged(supply)` отдаёт свежую накладную.
export default function SupplyMoney({ supply, readOnly, onChanged }) {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const [cargo, setCargo] = useState(null);
  const [cargoErr, setCargoErr] = useState("");
  const [stakes, setStakes] = useState(undefined);   // undefined — окно закрыто, null — «только мои»
  const [suppliers, setSuppliers] = useState([]);
  const [paying, setPaying] = useState(null);
  const [calc, setCalc] = useState(null);
  const [busy, setBusy] = useState(false);
  const hasStakes = (supply.stakes || []).length > 0;

  const loadSuppliers = () => api.get("/warehouse/suppliers/").then((r) => setSuppliers(r.data.results || r.data)).catch(() => {});
  useEffect(() => {
    if (!hasStakes || readOnly) return setCalc(null);
    api.get(`/warehouse/supplies/${supply.id}/stakes/`).then((r) => setCalc(r.data)).catch(() => {});
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supply]);

  const fail = (e) => toast(apiError(e, t("common.error")), "error");
  const refresh = () => api.get(`/warehouse/supplies/${supply.id}/`).then((r) => onChanged?.(r.data)).catch(fail);

  async function saveCargo() {
    if (!(Number(cargo.amount) > 0)) return setCargoErr(t("fin3.needAmount"));
    setBusy(true);
    try {
      const { data } = await api.post(`/warehouse/supplies/${supply.id}/cargo/`, cargoPayload(cargo));
      const late = (data.cargos[data.cargos.length - 1] || {}).to_cogs;
      setCargo(null);
      onChanged?.(data);
      toast(Number(late) > 0 ? t("cargo.addedLate", { sum: som(late) }) : t("cargo.added"));
    } catch (e) { fail(e); } finally { setBusy(false); }
    return undefined;
  }
  async function dropCargo(c) {
    if (!(await confirm(t("cargo.deleteConfirm", { sum: som(c.amount) })))) return;
    try {
      await api.delete(`/warehouse/supplies/${c.id}/`);
      await refresh();
      toast(t("cargo.deleted"));
    } catch (e) { fail(e); }
  }
  const stakeLines = supply.lines.map((l) => ({ key: String(l.id), label: l.material_name, cost: Number(l.full_cost) }));
  async function saveStakes() {
    const problem = stakesProblem(stakes, Number(supply.landed_total), stakeLines);
    if (problem) return toast(t(problem), "error");
    setBusy(true);
    try {
      const { data: people } = await api.get("/finance/participants/");
      const owner = people.find((p) => p.is_owner)?.id;
      const { data } = await api.post(`/warehouse/supplies/${supply.id}/stakes/`, {
        stakes: stakesPayload(stakes, owner, (key) => ({ line: Number(key) }), Number(supply.landed_total), stakeLines),
      });
      setStakes(undefined);
      onChanged?.(data);
      toast(t("common.saved"));
    } catch (e) { fail(e); } finally { setBusy(false); }
    return undefined;
  }

  const cargoTotal = Number(supply.cargo_total || 0);
  const lineOwners = (l) => {
    const own = (supply.stakes || []).filter((s) => s.line === l.id);
    return own.length ? { own: true, list: own } : { own: false, list: (supply.stakes || []).filter((s) => s.line == null) };
  };
  const basisOf = (l) => (Number(l.full_unit_cost) && Number(l.full_cost) ? (Number(l.cost) * Number(l.full_unit_cost)) / Number(l.full_cost) : null);

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between", margin: "18px 0 8px", flexWrap: "wrap", gap: 8 }}>
        <h3 style={{ margin: 0 }}>{t("cargo.title")}</h3>
        {!readOnly && (
          <span className="row" style={{ margin: 0, gap: 8 }}>
            <button type="button" className="secondary row-btn" onClick={() => { loadSuppliers(); setCargoErr(""); setCargo({ ...emptyCargo(), received_on: today() }); }}>
              + {t(cargoTotal ? "cargo.addMore" : "cargo.addLater")}
            </button>
            <button type="button" className="secondary row-btn" onClick={() => setStakes(stakesValue(supply))}>{t("cargo.whoseMoney")}</button>
          </span>
        )}
      </div>
      {(supply.cargos || []).length === 0 && <p className="muted" style={{ fontSize: 13, margin: 0 }}>{t("cargo.none")}</p>}
      {(supply.cargos || []).map((c) => (
        <div className="crow" key={c.id}>
          <span className="k">
            {formatDate(c.received_on)} · {c.supplier_name || t("cargo.noCarrier")} · {t(`cargo.basis_${c.basis || "SUM"}`)}
            {Number(c.to_cogs) > 0 ? <div className="muted" style={{ fontSize: 12 }}>{t("cargo.lateNote", { sum: som(c.to_cogs) })}</div> : null}
          </span>
          <span>
            <strong>{som(c.amount)}</strong>
            {Number(c.debt) > 0 ? <span style={{ color: "var(--danger-ink)" }}> · {t("cargo.debt", { sum: som(c.debt) })}</span> : <span className="muted"> · {t("supplies.paid")}</span>}{" "}
            {!readOnly && Number(c.debt) > 0 && <button type="button" className="secondary row-btn" onClick={() => setPaying(c)}>{t("suppliersDebt.pay")}</button>}
            {!readOnly && <button type="button" className="ghost row-danger" aria-label={t("common.delete")} onClick={() => dropCargo(c)}><Icon name="trash" size={14} /></button>}
          </span>
        </div>
      ))}

      {(cargoTotal > 0 || hasStakes) && (
        <div className="table-scroll" style={{ marginTop: 10 }}>
          <table className="table plain-table">
            <thead><tr>
              <th>{t("common.name")}</th><th className="r">{t("cargo.buyUnit")}</th><th className="r">{t("supplies.lineCost")}</th>
              <th className="r">{t("cargo.share")}</th><th className="r">{t("cargo.cargo")}</th><th className="r">{t("cargo.lotTotal")}</th>
              <th className="r">{t("cargo.fullUnit")}</th>{hasStakes && <th>{t("cargo.whose")}</th>}
            </tr></thead>
            <tbody>
              {supply.lines.map((l) => {
                const o = lineOwners(l);
                return (
                  <tr key={l.id}>
                    <td><strong>{l.material_name}</strong></td>
                    <td className="r">{basisOf(l) == null ? "—" : num(basisOf(l))}</td>
                    <td className="r">{num(l.cost)}</td>
                    <td className="r">{cargoTotal ? `${num(Math.round((Number(l.cargo_cost) * 1000) / cargoTotal) / 10)}%` : "—"}</td>
                    <td className="r">{Number(l.cargo_cost) ? `+${num(l.cargo_cost)}` : "—"}</td>
                    <td className="r">{num(l.full_cost)}</td>
                    <td className="r"><strong>{l.full_unit_cost == null ? "—" : num(l.full_unit_cost)}</strong> <span className="muted">/{l.return_unit}</span></td>
                    {hasStakes && <td><Owners owners={o.list} /> <span className="muted" style={{ fontSize: 12 }}>{t(o.own ? "cargo.own" : "cargo.likeSupply")}</span></td>}
                  </tr>
                );
              })}
            </tbody>
            <tfoot><tr>
              <td>{t("fin3.total")}</td><td /><td className="r">{num(supply.total_cost)}</td><td className="r">{cargoTotal ? "100%" : ""}</td>
              <td className="r">{num(cargoTotal)}</td><td className="r">{num(supply.landed_total)}</td><td />{hasStakes && <td />}
            </tr></tfoot>
          </table>
        </div>
      )}

      {calc?.participants?.length > 0 && (
        <>
          <h3 style={{ margin: "18px 0 4px" }}>{t("cargo.calcTitle")}</h3>
          <p className="muted" style={{ fontSize: 13, margin: "0 0 8px" }}>
            {t("cargo.calcHint", { revenue: num(calc.revenue), cost: num(calc.cost), profit: num(calc.profit) })}
            {Number(calc.written_off) > 0 ? ` ${t("investors.writtenOff", { sum: som(calc.written_off) })}` : ""}
          </p>
          <div className="table-scroll">
            <table className="table plain-table">
              <thead><tr>
                <th>{t("cargo.member")}</th><th className="r">{t("investors.share")}</th><th className="r">{t("investors.invested")}</th>
                <th className="r">{t("investors.returned")}</th><th className="r">{t("investors.profit")}</th><th className="r">{t("investors.due")}</th>
                <th className="r">{t("cargo.leftAll")}</th>
              </tr></thead>
              <tbody>
                {calc.participants.map((p) => (
                  <tr key={p.participant}>
                    <td><strong>{p.name}</strong></td><td className="r">{num(p.share)}%</td><td className="r">{num(p.invested)}</td>
                    <td className="r">{num(p.back)}</td><td className="r">{num(p.extra)}</td><td className="r"><strong>{num(p.due)}</strong></td>
                    <td className="r">{p.is_owner ? "—" : num(p.left_total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {cargo && (
        <Modal wide title={t("cargo.title")} onClose={() => setCargo(null)}
          footer={<><button className="secondary" onClick={() => setCargo(null)}>{t("common.cancel")}</button><button disabled={busy} onClick={saveCargo}>{t("cargo.record")}</button></>}>
          <CargoFields value={cargo} onChange={(c) => { setCargo(c); setCargoErr(""); }} suppliers={suppliers} onSuppliers={loadSuppliers}
            withDate minDate={supply.received_on} error={cargoErr} />
          <p className="fin-lands">{t("cargo.lateHint")}</p>
        </Modal>
      )}
      {stakes !== undefined && (
        <Modal title={t("cargo.whoseMoney")} onClose={() => setStakes(undefined)}
          footer={<><button className="secondary" onClick={() => setStakes(undefined)}>{t("common.cancel")}</button><button disabled={busy} onClick={saveStakes}>{t("common.save")}</button></>}>
          <StakesEditor value={stakes} onChange={setStakes} total={Number(supply.landed_total)} lines={stakeLines} />
        </Modal>
      )}
      {paying && (
        <PaySupplierModal
          row={{ kind: "SUPPLY", id: paying.id, label: `${t("cargo.cargo")} ${paying.number || ""}`, supplier: paying.supplier_name, debt: paying.debt,
            currency: paying.currency, debt_foreign: paying.currency === "KGS" ? null : Number(paying.debt) / Number(paying.rate), supply_rate: paying.rate }}
          onClose={() => setPaying(null)}
          onPaid={() => { setPaying(null); refresh(); }}
        />
      )}
    </>
  );
}

/** Накладная из «Финансов»: только смотреть и вести деньги, без правки строк. */
export function SupplyView({ id, readOnly, onClose, onChanged }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [supply, setSupply] = useState(null);
  const [paying, setPaying] = useState(false);
  useEffect(() => {
    api.get(`/warehouse/supplies/${id}/`).then((r) => setSupply(r.data)).catch((e) => { toast(apiError(e, t("common.error")), "error"); onClose(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (!supply) return null;
  const rows = [
    [t("supplies.date"), formatDate(supply.received_on)], [t("supplies.supplier"), supply.supplier_name || "—"],
    [t("supplies.total"), som(supply.total_cost)], [t("supplies.paidTo"), som(supply.paid_total)], [t("supplies.debt"), som(supply.debt)],
  ];
  return (
    <Modal wide title={`${t("supplies.docTitle")} ${supply.number || `#${supply.id}`}`} onClose={onClose}
      footer={
        <>
          {!readOnly && !supply.is_opening && Number(supply.debt) > 0 && <button onClick={() => setPaying(true)}>{t("supplies.payBtn")}</button>}
          <button className="secondary" onClick={onClose}>{t("common.close")}</button>
        </>
      }>
      {rows.map(([k, v]) => <div className="crow" key={k}><span className="k">{k}</span><span>{v}</span></div>)}
      <div className="table-scroll" style={{ marginTop: 10 }}>
        <table className="table plain-table">
          <thead><tr><th>{t("common.name")}</th><th className="r">{t("supplies.received")}</th><th className="r">{t("supplies.lineCost")}</th></tr></thead>
          <tbody>{supply.lines.map((l) => <tr key={l.id}><td>{l.material_name}</td><td className="r">{num(l.quantity)} {l.unit}</td><td className="r">{num(l.cost)}</td></tr>)}</tbody>
        </table>
      </div>
      {!supply.is_opening && <SupplyMoney supply={supply} readOnly={readOnly} onChanged={(s) => { setSupply(s); onChanged?.(); }} />}
      {paying && (
        <PaySupplierModal
          row={{ kind: "SUPPLY", id: supply.id, label: `${t("supplies.docTitle")} ${supply.number || `#${supply.id}`}`, supplier: supply.supplier_name,
            debt: supply.debt, currency: supply.currency, debt_foreign: supply.debt_foreign, supply_rate: supply.rate }}
          onClose={() => setPaying(false)}
          onPaid={() => {
            setPaying(false);
            api.get(`/warehouse/supplies/${id}/`).then((r) => { setSupply(r.data); onChanged?.(); }).catch(() => {});
          }}
        />
      )}
    </Modal>
  );
}
