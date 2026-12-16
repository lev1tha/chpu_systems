import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { num, som } from "./common.jsx";

// «Кому сколько прибыли»: чистая прибыль периода по участникам. Доля считается
// сама — из денег, вложенных в проданный товар. Без участников блока нет.
export default function ProfitSplit({ period, revision, onOpen }) {
  const { t } = useTranslation();
  const [data, setData] = useState(null);
  useEffect(() => {
    api.get("/finance/profit-split/", { params: period }).then((r) => setData(r.data)).catch(() => setData(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period.date_from, period.date_to, revision]);
  if (!data || data.rows.length < 2) return null;
  return (
    <section className="card">
      <h3>{t("split.title")}</h3>
      <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>{t("split.hint", { net: som(data.net_profit) })}</p>
      {data.rows.map((r) => (
        <div className="split-row" key={r.participant}>
          <div>
            <button type="button" className="ghost bills-link" onClick={() => onOpen(r.participant)}>{r.name}</button>
            <span className="muted">{t("split.sold", { sum: num(r.sold) })}</span>
          </div>
          <span className="split-share">{r.share == null ? "—" : `${num(r.share)} %`}</span>
          <strong>{som(r.amount)}</strong>
          <div className="fin-bar"><div style={{ width: `${Math.max(0, Math.min(100, Number(r.share) || 0))}%` }} /></div>
        </div>
      ))}
      {data.rows.filter((r) => !r.is_owner && Number(r.left)).map((r) => (
        <div className="crow mat-result" key={r.participant}><span>{t(Number(r.left) > 0 ? "split.left" : "split.over", { name: r.name })}</span><strong>{som(Math.abs(Number(r.left)))}</strong></div>
      ))}
    </section>
  );
}
