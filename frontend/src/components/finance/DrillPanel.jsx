import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { useDialog } from "../../hooks/useDialog.js";
import { formatDate } from "../../utils/format.js";
import { isCanceled, useLatest } from "../../utils/latest.js";
import Icon from "../Icon.jsx";
import LoadError from "../LoadError.jsx";
import { drillLabel, num, som } from "./common.jsx";

const STEP = 100;

// «Из чего сложилось»: операции под цифрой отчёта. Итог панели всегда равен
// цифре, по которой кликнули, — сервер считает его теми же записями
// (`finance/reports/drill.py`). Строка открывает документ либо следующий
// уровень; «Назад» возвращает на цифру выше.
export default function DrillPanel({ target, period, onClose, onOpenLink, canOpen = () => true, reloadKey = 0 }) {
  const { t } = useTranslation();
  const [path, setPath] = useState([target]);
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(STEP);
  const next = useLatest();
  const { dialogProps, titleId } = useDialog({ onClose });
  const here = path[path.length - 1];

  function load() {
    setFailed(false);
    api.get("/finance/drill/", {
      params: {
        report: here.report, line: here.line,
        date_from: here.date_from || period.date_from, date_to: here.date_to || period.date_to,
      },
      signal: next(),
    })
      .then((r) => setData(r.data))
      .catch((e) => { if (!isCanceled(e)) setFailed(true); });
  }
  useEffect(() => {
    setData(null);
    setLimit(STEP);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  // Операцию под панелью поправили — цифры перечитываем, не моргая списком.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (reloadKey) load(); }, [reloadKey]);

  const title = data ? drillLabel(t, here.report, here.line, data.title) : "…";
  const dated = data?.rows.some((r) => r.date);
  const go = (r) => {
    if (r.drill) {
      setPath([...path, {
        ...r.drill,
        date_from: r.drill.date_from || here.date_from, date_to: r.drill.date_to || here.date_to,
      }]);
    } else if (r.link) onOpenLink(r.link);
  };

  return (
    <div className="drill-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="drill" {...dialogProps}>
        <div className="drill-head">
          <div>
            <span className="drill-kicker">{t("fin3.madeOf")}</span>
            <h2 id={titleId}>{title}</h2>
            <span className="muted">{data ? som(data.amount) : t("common.loading")}</span>
          </div>
          <button type="button" className="ghost" onClick={onClose} aria-label={t("common.close")}><Icon name="x" size={18} /></button>
        </div>
        {path.length > 1 && (
          <button type="button" className="ghost drill-back" onClick={() => setPath(path.slice(0, -1))}>← {t("fin3.back")}</button>
        )}
        {failed && <LoadError onRetry={load} />}
        {data && (
          <>
            <div className="drill-rows">
              {data.rows.length === 0 && <p className="muted" style={{ padding: 14, margin: 0 }}>{t("fin3.noOperations")}</p>}
              {data.rows.slice(0, limit).map((r, i) => {
                const open = !!(r.drill || (r.link && canOpen(r.link)));
                const Tag = open ? "button" : "div";
                return (
                  <Tag key={i} className={`drill-row${open ? " open" : ""}`} {...(open ? { type: "button", onClick: () => go(r) } : {})}>
                    {dated && <span className="d">{r.date ? formatDate(r.date) : ""}</span>}
                    <span className="m">
                      <span className="l">{r.drill ? drillLabel(t, r.drill.report, r.drill.line, r.label) : r.label}</span>
                      {(r.who || r.note) && r.note !== "rest" ? <span className="w">{[r.who, r.note].filter(Boolean).join(" · ")}</span> : null}
                    </span>
                    <span className="s">{num(r.amount)}</span>
                  </Tag>
                );
              })}
            </div>
            {data.rows.length > limit && (
              <button type="button" className="secondary" onClick={() => setLimit(limit + STEP)}>
                {t("fin3.showMore", { n: data.rows.length - limit })}
              </button>
            )}
            <div className="drill-total"><span>{t("fin3.total")}</span><span>{num(data.amount)}</span></div>
            <p className="muted drill-note">{data.exact ? t("fin3.drillExact") : t("fin3.drillRest")}</p>
          </>
        )}
      </aside>
    </div>
  );
}
