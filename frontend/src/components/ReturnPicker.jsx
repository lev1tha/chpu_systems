import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import { formatDate, formatNumber } from "../utils/format.js";
import Modal from "./Modal.jsx";
import SupplyReturnModal from "./SupplyReturnModal.jsx";
import { useUI } from "./UIProvider.jsx";

/** «Вернуть поставщику» из карточки материала (D-254): приходы, от которых ещё
 *  что-то лежит на полке. Один такой — сразу окно возврата. */
export default function ReturnPicker({ material, onClose, onDone }) {
  const { t } = useTranslation();
  const { toast } = useUI();
  const [rows, setRows] = useState(null);
  const [picked, setPicked] = useState(null);
  const [noPrice, setNoPrice] = useState(false);   // у части приходов цена ещё не вписана
  useEffect(() => {
    api.get("/warehouse/supplies/", { params: { material: material.id, page_size: 200 } })
      .then((r) => {
        let list = (r.data.results || r.data).filter((s) => !s.is_opening)
          .map((s) => ({ supply: s, lines: s.lines.filter((l) => l.material === material.id && Number(l.returnable) > 0) }))
          .filter((x) => x.lines.length);
        setNoPrice(list.some((x) => x.lines.some((l) => !l.price_known)));
        list = list.filter((x) => x.lines.every((l) => l.price_known));
        setRows(list);
        if (list.length === 1) setPicked(list[0].supply);
      })
      .catch((e) => { toast(apiError(e, t("common.error")), "error"); onClose(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (picked) return <SupplyReturnModal supply={picked} materialId={material.id} onClose={onClose} onDone={() => { onDone?.(); onClose(); }} />;
  return (
    <Modal title={t("stock4.returnOf", { name: material.name })} onClose={onClose}>
      {!rows ? <p className="muted">{t("common.loading")}</p> : rows.length ? (
        <>
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>{t("stock4.returnWhich")}</p>
          <div className="pick-list">
            {rows.map(({ supply: s, lines }) => (
              <button type="button" className="secondary pick" key={s.id} onClick={() => setPicked(s)}>
                <strong>{s.supplier_name || t("supplies.docTitle")} · {formatDate(s.received_on)}</strong>
                <span className="muted">{t("supplies.docTitle")} {s.number || `#${s.id}`} · {t("stock4.canReturn", { n: lines.map((l) => `${formatNumber(l.returnable, { max: 2 })} ${l.return_unit}`).join(", ") })}</span>
              </button>
            ))}
          </div>
        </>
      ) : <p className="muted" style={{ marginTop: 0 }}>{t(noPrice ? "stock4.returnNeedsPrice" : "stock4.returnNone")}</p>}
      {noPrice && rows?.length > 0 && <p className="muted" style={{ fontSize: 13 }}>{t("stock4.returnNeedsPrice")}</p>}
    </Modal>
  );
}
