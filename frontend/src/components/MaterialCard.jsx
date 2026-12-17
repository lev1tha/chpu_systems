import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { formatDate } from "../utils/format.js";
import Modal from "./Modal.jsx";
import { MoveAmount, MoveType, moveText } from "./StockJournal.jsx";

// Карточка материала (D-251): сколько есть и почём, всё, что делают каждый день,
// и последние движения — куда ушло. Редкое — под «Ещё».
export default function MaterialCard({ material, facts, actions, rare, danger, onHistory, onClose }) {
  const { t } = useTranslation();
  const [moves, setMoves] = useState(null);
  useEffect(() => {
    api.get("/warehouse/inventory-logs/", { params: { material: material.id, page_size: 5 } })
      .then((r) => setMoves({ rows: r.data.results.slice(0, 5), count: r.data.count })).catch(() => setMoves({ rows: [], count: 0 }));
    // Остаток изменился — значит, появилась и запись.
  }, [material.id, material.quantity]);
  const extra = (rare || []).filter(Boolean);
  return (
    <Modal title={material.name} onClose={onClose}>
      <div className="mat-facts">
        {facts.filter((f) => f && f[1] != null && f[1] !== "").map(([label, value]) => (
          <div className="crow" key={label}><span className="k">{label}</span><span>{value}</span></div>
        ))}
      </div>
      <div className="mat-actions">
        {actions.filter(Boolean).map(([label, onClick], i) => (
          <button type="button" className={i ? "secondary" : ""} key={label} onClick={onClick}>{label}</button>
        ))}
      </div>

      <h3 style={{ margin: "20px 0 4px" }}>{t("stock3.tab.movement")}</h3>
      {moves && !moves.rows.length && <p className="muted" style={{ margin: 0 }}>{t("stock4.noMoves")}</p>}
      {moves?.rows.map((r) => (
        <div className="move" key={r.id}>
          <div><MoveType row={r} /><span className="muted">{formatDate(r.happened_at)}{moveText(r, t) ? ` · ${moveText(r, t)}` : ""}</span></div>
          <MoveAmount row={r} />
        </div>
      ))}
      {moves?.count > 5 && <button type="button" className="ghost fin-more" onClick={onHistory}>{t("stock4.allMoves", { n: moves.count })}</button>}

      {(extra.length > 0 || danger) && (
        <details className="rc-more">
          <summary>{t("stock3.more")}</summary>
          <div className="mat-actions" style={{ marginTop: 0 }}>
            {extra.map(([label, onClick, title]) => <button type="button" className="secondary" key={label} title={title} onClick={onClick}>{label}</button>)}
          </div>
          {danger && <button type="button" className="ghost row-danger" style={{ marginTop: 8 }} onClick={danger}>{t("stock3.deleteMaterial")}</button>}
        </details>
      )}
    </Modal>
  );
}
