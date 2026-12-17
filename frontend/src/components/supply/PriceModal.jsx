import { useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { num, som } from "../finance/common.jsx";
import { focusFirstInvalid } from "../Field.jsx";
import Modal from "../Modal.jsx";
import { useUI } from "../UIProvider.jsx";
import { parseNumber } from "../../utils/pasteTable.js";
import StakesEditor, { stakesPayload, stakesProblem } from "./StakesEditor.jsx";

/** Складовщик принял товар, администратор вписывает суммы и сразу — чьи деньги
 *  (D-250). Оба ответа уходят одним запросом: и согласие инвестора одно. */
export default function PriceModal({ supply, onClose, onSaved }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const waiting = supply.lines.filter((l) => !l.price_known);
  const [costs, setCosts] = useState({});
  const [funds, setFunds] = useState(supply.funds_known ? "OWN" : null);
  const [stakes, setStakes] = useState(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const costOf = (l) => (l.price_known ? Number(l.cost) : parseNumber(costs[l.id] ?? ""));
  const empty = waiting.filter((l) => costOf(l) == null || costOf(l) < 0);
  const goods = supply.lines.reduce((s, l) => s + (costOf(l) || 0), 0);
  const total = goods + Number(supply.cargo_total || 0);
  // Карго уже лежит на партиях — к новой сумме строки прибавляем его долю.
  const lines = supply.lines.map((l) => ({ key: String(l.id), label: l.material_name, cost: (costOf(l) || 0) + Number(l.cargo_cost || 0) }));
  const size = (l) => (l.return_total != null && l.return_unit ? `${num(l.return_total)} ${l.return_unit}` : `${num(l.quantity)} ${l.unit}`);

  async function save() {
    setTried(true);
    if (empty.length) return focusFirstInvalid();
    if (!funds) return toast(t("stock3.whoseNeeded"), "error");
    const bad = stakesProblem(stakes, total, lines);
    if (bad) return toast(t(bad), "error");
    setBusy(true);
    try {
      const owner = stakes ? (await api.get("/finance/participants/")).data.find((p) => p.is_owner)?.id : null;
      const { data } = await api.post(`/warehouse/supplies/${supply.id}/prices/`, {
        lines: waiting.map((l) => ({ line: l.id, cost: costOf(l) })),
        ...(supply.funds_known ? {} : { own_money: funds === "OWN", stakes: stakesPayload(stakes, owner, (key) => ({ line: Number(key) }), total, lines) }),
      });
      toast(t("stock4.priceSaved"));
      onSaved(data);
    } catch (e) {
      toast(apiError(e, t("common.error")), "error");
    } finally {
      setBusy(false);
    }
    return undefined;
  }
  return (
    <Modal wide="mid" title={t("stock4.setPriceTitle", { n: supply.number || `#${supply.id}` })} onClose={onClose}
      footer={<button type="button" className="op-save" disabled={busy} onClick={save}>{busy ? t("common.loading") : goods > 0 ? t("stock4.savePriceSum", { sum: som(goods) }) : t("common.save")}</button>}>
      {waiting.map((l) => (
        <div className="count-row" key={l.id}>
          <div className="count-name"><strong>{l.material_name}</strong><span className="muted">{size(l)} · {t("stock4.lastTime", { sum: som(l.cost) })}</span></div>
          <label className="stake-unit">
            <input type="text" inputMode="decimal" aria-label={`${t("supplies.lineCost")}: ${l.material_name}`} placeholder="0"
              aria-invalid={tried && empty.includes(l) ? "true" : undefined}
              value={costs[l.id] ?? ""} onChange={(e) => setCosts((c) => ({ ...c, [l.id]: e.target.value }))} />
            <span>{t("supplies.currencySom")}</span>
          </label>
        </div>
      ))}
      {!supply.funds_known && (
        <section className={`sup-sec${tried && !funds ? " sup-need" : ""}`} style={{ marginTop: 14 }}>
          <StakesEditor value={stakes} chosen={funds} onChoose={setFunds} onChange={setStakes} total={total} lines={lines} />
        </section>
      )}
    </Modal>
  );
}
