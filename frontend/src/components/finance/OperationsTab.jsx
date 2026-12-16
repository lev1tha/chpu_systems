import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../../api/api.js";
import { formatDate } from "../../utils/format.js";
import { isCanceled, useLatest } from "../../utils/latest.js";
import DataTable from "../DataTable.jsx";
import LoadError from "../LoadError.jsx";
import { signed, som } from "./common.jsx";

const FILTERS = {
  ALL: "", EXPENSES: "EXPENSE", INVESTMENTS: "INVESTMENT", DIVIDENDS: "DIVIDEND,DIVIDEND_IN", WITHDRAWALS: "WITHDRAWAL",
  ADVANCES: "ADVANCE", LOANS: "OWNER_IN,LOAN_IN,LOAN_OUT", INVESTORS: "INVESTOR_IN,INVESTOR_OUT",
};

// Один журнал всего, что вносят руками. Клик по строке — правка.
export default function OperationsTab({ period, revision, kinds, onOpen }) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState("ALL");
  const [kind, setKind] = useState("");
  const [search, setSearch] = useState("");
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const next = useLatest();

  function load() {
    setFailed(false);
    api.get("/finance/operations/", {
      params: { ...period, type: FILTERS[filter], ...(kind ? { kind } : {}), ...(search.trim() ? { search: search.trim() } : {}) },
      signal: next(),
    })
      .then((r) => setData(r.data))
      .catch((e) => { if (!isCanceled(e)) setFailed(true); });
  }
  useEffect(() => {
    const id = setTimeout(load, search ? 300 : 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period.date_from, period.date_to, filter, kind, search, revision]);

  const account = (a) => (a === "CASH" ? t("suppliersDebt.cash") : a === "BANK" ? t("suppliersDebt.bank") : t("fin3.noMoney"));
  const columns = [
    { key: "date", label: t("cash.date"), render: (r) => formatDate(r.date) },
    { key: "type", label: t("fin3.type"), render: (r) => <span className={`op-chip t-${r.type}`}>{t(`fin3.op.${r.type}`)}</span> },
    {
      key: "label", label: t("fin3.articleAndWhat"),
      render: (r) => (
        <>
          <span>{[r.source === "expense" ? r.label : null, r.name].filter(Boolean).join(" · ") || t(`fin3.op.${r.type}`)}</span>
          {r.useful_life_months ? <span className="muted"> · {t("fin3.lifeN", { n: r.useful_life_months })}</span> : null}
          {r.note ? <div className="muted" style={{ fontSize: 12 }}>{r.note}</div> : null}
        </>
      ),
    },
    { key: "account", label: t("cash.account"), render: (r) => account(r.account) },
    { key: "who", label: t("cash.who"), render: (r) => <span className="muted">{r.who || "—"}</span> },
    {
      key: "amount", label: t("cash.amount"),
      render: (r) => <strong style={{ color: r.cashless ? "var(--ink-muted)" : Number(r.amount) > 0 ? "var(--ok-ink)" : undefined }}>{signed(r.amount)}</strong>,
    },
  ];

  return (
    <div className="fin-stack">
      <div className="row" style={{ gap: 8, margin: 0, flexWrap: "wrap", alignItems: "center" }}>
        {Object.keys(FILTERS).map((k) => (
          <button key={k} type="button" className={`fin-chip${filter === k ? " on" : ""}`} aria-pressed={filter === k}
            onClick={() => { setFilter(k); setKind(""); }}>
            {t(`fin3.filter.${k}`)}
          </button>
        ))}
      </div>
      <div className="row" style={{ gap: 8, margin: 0, flexWrap: "wrap" }}>
        <input className="search" type="search" value={search} placeholder={t("common.search")} aria-label={t("common.search")}
          onChange={(e) => setSearch(e.target.value)} style={{ maxWidth: 280 }} />
        {["ALL", "EXPENSES", "INVESTMENTS"].includes(filter) && (
          <select value={kind} aria-label={t("fin3.article")} onChange={(e) => setKind(e.target.value)} style={{ maxWidth: 260 }}>
            <option value="">{t("fin3.allArticles")}</option>
            {kinds.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
          </select>
        )}
      </div>
      {failed && <LoadError onRetry={load} />}
      {!failed && !data && <p className="muted">{t("common.loading")}</p>}
      {!failed && data && (
        <>
          <DataTable columns={columns} rows={data.rows} rowKey="key" onRowClick={onOpen} />
          {data.rows.length > 0 && (
            <div className="crow"><span className="k">{t("fin3.opTotals")}</span>
              <strong>−{som(Math.abs(Number(data.total_out)))}{Number(data.total_in) ? ` · +${som(data.total_in)}` : ""}</strong></div>
          )}
        </>
      )}
      <p className="muted" style={{ margin: 0 }}>{t("fin3.operationsNote")}</p>
    </div>
  );
}
