import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import { useAuth } from "../auth/AuthContext.jsx";
import { num, Segmented, som } from "../components/finance/common.jsx";
import Modal from "../components/Modal.jsx";
import { SupplyHead, SupplyLines } from "../components/supply/SupplyMoney.jsx";
import { useUI } from "../components/UIProvider.jsx";
import { formatDateTime } from "../utils/format.js";

const TONE = { PENDING: "amber", APPROVED: "ok", REJECTED: "red", FAILED: "red", CANCELLED: "" };

// Кто сколько дал за товар — крупно: это инвестор и сверяет.
function WhoPaid({ supply }) {
  const { t } = useTranslation();
  const people = {};
  (supply.stakes || []).forEach((s) => {
    const p = (people[s.name] ||= { name: s.name, is_owner: s.is_owner, amount: 0 });
    p.amount += Number(s.amount);
  });
  const rows = Object.values(people);
  const whole = Number(supply.landed_total);
  if (!rows.length) return <p className="callout">{t("approve.ownerOnly", { sum: som(whole) })}</p>;
  return (
    <div className="who-paid">
      {rows.sort((a, b) => a.is_owner - b.is_owner).map((p) => (
        <div key={p.name}><span>{p.name}</span><strong>{som(p.amount)}</strong><em>{whole > 0 ? `${num(Math.round((p.amount * 1000) / whole) / 10)} %` : ""}</em></div>
      ))}
    </div>
  );
}

/** Согласования: инвестор решает, остальные видят, что ждёт и чем кончилось. */
export default function Approvals() {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const { isInvestor } = useAuth();
  const [view, setView] = useState("PENDING");
  const [rows, setRows] = useState(null);
  const [rejecting, setRejecting] = useState(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(0);
  const load = () => api.get("/approvals/", { params: { status: view, page_size: 100 } })
    .then((r) => setRows(r.data.results || r.data)).catch((e) => toast(apiError(e, t("common.error")), "error"));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setRows(null); load(); }, [view]);

  async function act(row, what, body = {}) {
    setBusy(row.id);
    try {
      const { data } = await api.post(`/approvals/${row.id}/${what}/`, body);
      if (data.status === "FAILED") toast(t("approve.failed", { why: data.note }), "error");
      else toast(t(data.status === "PENDING" ? "approve.waitOthers" : `approve.done.${data.status}`));
      window.dispatchEvent(new Event("approvals-changed"));
      load();
    } catch (e) { toast(apiError(e, t("common.error")), "error"); } finally { setBusy(0); }
  }
  return (
    <>
      <h1>{t("approve.title")}</h1>
      <p className="muted" style={{ maxWidth: "62ch" }}>{t(isInvestor ? "approve.hintInvestor" : "approve.hintStaff")}</p>
      <Segmented label={t("approve.title")} value={view} onChange={setView}
        options={[{ key: "PENDING", label: t("approve.pending") }, { key: "done", label: t("approve.history") }]} />
      {rows === null && <p className="muted">{t("common.loading")}</p>}
      {rows?.length === 0 && <p className="muted" style={{ margin: "28px 0", textAlign: "center" }}>{t(view === "PENDING" ? "approve.none" : "approve.noHistory")}</p>}
      <div className="bill-list">
        {(rows || []).map((r) => (
          <article className="card" key={r.id} style={{ margin: 0 }}>
            <div className="bills-head" style={{ marginBottom: 6 }}>
              <span className="muted" style={{ fontSize: 13 }}>{t(`approve.area.${r.area}`)} · {r.author_name} · {formatDateTime(r.created_at)}</span>
              <span className={`badge ${TONE[r.status]}`}>{t(`approve.status.${r.status}`)}</span>
            </div>
            <p style={{ margin: 0, fontWeight: 600, whiteSpace: "pre-line" }}>{r.summary}</p>
            {r.details?.supply && (
              <>
                <h3 style={{ margin: "14px 0 6px", fontSize: 15 }}>{t("approve.whoPaid")}</h3>
                <WhoPaid supply={r.details.supply} />
                <details className="rc-more">
                  <summary>{t("approve.goods")}</summary>
                  <SupplyHead supply={r.details.supply} />
                  <SupplyLines supply={r.details.supply} money />
                </details>
              </>
            )}
            {r.note && <p className="muted" style={{ margin: "8px 0 0" }}>{r.note}</p>}
            {r.status === "PENDING" && r.voted && <p className="muted" style={{ margin: "8px 0 0" }}>{t("approve.waitOthers")}</p>}
            {r.status === "PENDING" && isInvestor && !r.voted && (
              <div className="bill-actions" style={{ marginTop: 14 }}>
                <button type="button" disabled={busy === r.id} onClick={() => act(r, "approve")}>{t("approve.yes")}</button>
                <button type="button" className="secondary" disabled={busy === r.id} onClick={() => { setNote(""); setRejecting(r); }}>{t("approve.no")}</button>
              </div>
            )}
            {r.status === "PENDING" && r.mine && (
              <button type="button" className="ghost row-danger" style={{ marginTop: 8 }} onClick={async () => { if (await confirm(t("approve.cancelConfirm"))) act(r, "cancel"); }}>{t("approve.cancel")}</button>
            )}
          </article>
        ))}
      </div>
      {rejecting && (
        <Modal title={t("approve.no")} onClose={() => setRejecting(null)}
          footer={<button className="op-save" onClick={() => { act(rejecting, "reject", { note }); setRejecting(null); }}>{t("approve.no")}</button>}>
          <label htmlFor="reject-note">{t("approve.why")}</label>
          <textarea id="reject-note" rows={3} style={{ width: "100%" }} value={note} maxLength={500} placeholder={t("approve.whyPh")} onChange={(e) => setNote(e.target.value)} />
        </Modal>
      )}
    </>
  );
}
