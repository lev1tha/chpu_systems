import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { formatDate } from "../../utils/format.js";
import { num } from "../finance/common.jsx";
import Modal from "../Modal.jsx";
import { Owners } from "./SupplyMoney.jsx";

const COLLAPSED = 8;

// Партии материала: у каждой своя себестоимость и свои доли. Продажа берёт
// самую старую партию с остатком. Распроданные старые — по кнопке.
export default function LotMoney({ materialId, reloadKey }) {
  const { t } = useTranslation();
  const [lots, setLots] = useState(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    api.get(`/warehouse/materials/${materialId}/lots/`).then((r) => setLots(r.data.lots)).catch(() => setLots([]));
  }, [materialId, reloadKey]);
  if (!lots) return <p className="muted">{t("common.loading")}</p>;
  if (!lots.length) return <p className="muted">{t("lotFix.noLots")}</p>;
  const firstLive = lots.findIndex((l) => l.state !== "SOLD");
  const from = all || lots.length <= COLLAPSED ? 0 : Math.max(0, Math.min(firstLive < 0 ? lots.length : firstLive, lots.length) - 2);
  return (
    <>
      <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>{t("cargo.lotsHint")}</p>
      {from > 0 && <button type="button" className="ghost" onClick={() => setAll(true)}>{t("cargo.showSold", { n: from })}</button>}
      <div className="table-scroll">
        <table className="table plain-table">
          <thead><tr>
            <th>{t("lotFix.lot")}</th><th>{t("supplies.supplier")}</th><th className="r">{t("cargo.buyUnit")}</th><th className="r">{t("cargo.cargo")}</th>
            <th className="r">{t("cargo.fullUnit")}</th><th className="r">{t("lotFix.left")}</th><th>{t("cargo.whose")}</th><th>{t("cargo.state")}</th>
          </tr></thead>
          <tbody>
            {lots.slice(from).map((l) => (
              <tr key={l.id} style={l.state === "SOLD" ? { color: "var(--ink-muted)" } : undefined}>
                <td>{formatDate(l.received_on)} · {l.supply_number || l.code || `№${l.id}`}</td>
                <td>{l.supplier || "—"}</td>
                <td className="r">{num(l.purchase_unit)}</td>
                <td className="r">{Number(l.cargo_unit) ? `+${num(l.cargo_unit)}` : "—"}</td>
                <td className="r"><strong>{num(l.full_unit)}</strong> /{l.unit}</td>
                <td className="r">{num(l.left)}</td>
                <td>{l.owners.length ? <Owners owners={l.owners} /> : <span className="muted">{t("cargo.ownerAll")}</span>}</td>
                <td><span className={`badge${l.state === "SELLING" ? " ok" : ""}`}>{t(`cargo.state_${l.state}`)}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function LotMoneyModal({ id, name, onClose }) {
  const { t } = useTranslation();
  return (
    <Modal wide title={t("lotFix.lotsTitle", { name: name || "" })} onClose={onClose} footer={<button onClick={onClose}>{t("common.close")}</button>}>
      <LotMoney materialId={id} />
    </Modal>
  );
}
