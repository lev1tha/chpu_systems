import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import DrillPanel from "../../components/finance/DrillPanel.jsx";
import HomeTab from "../../components/finance/HomeTab.jsx";
import { InvestorCard } from "../../components/finance/Investors.jsx";
import OperationModal from "../../components/finance/OperationModal.jsx";
import OperationsTab from "../../components/finance/OperationsTab.jsx";
import ReportsTab from "../../components/finance/ReportsTab.jsx";
import SettingsTab from "../../components/finance/SettingsTab.jsx";
import { monthCode, periodLabel, periodRange, PeriodSelect } from "../../components/finance/common.jsx";
import LoadError from "../../components/LoadError.jsx";
import ReceiptCard from "../../components/ReceiptCard.jsx";
import { LotMoneyModal } from "../../components/supply/LotMoney.jsx";
import { SupplyView } from "../../components/supply/SupplyMoney.jsx";
import Tabs from "../../components/Tabs.jsx";
import { useUI } from "../../components/UIProvider.jsx";
import { isCanceled, useLatest } from "../../utils/latest.js";

// «Финансы» v3: четыре вкладки и один период на все. Каждая цифра отчётов
// раскладывается до операции (`DrillPanel`), всё, что вносят руками, — кнопками
// «+ Приход» и «+ Расход». Работа станков и материалы — на «Обзоре».
const TABS = ["home", "reports", "operations", "settings"];
const stored = (key, fallback, allowed) => {
  try {
    const v = localStorage.getItem(key);
    return allowed.includes(v) ? v : fallback;
  } catch {
    return fallback;
  }
};
const remember = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* приватный режим — просто не запоминаем */
  }
};
// Статьи кассы, которые правятся окном операции, и их тип.
const OP_BY_ARTICLE = {
  DIVIDEND: "DIVIDEND", OWNER_OUT: "WITHDRAWAL", DEPOSIT: "OWNER_IN", LOAN_IN: "LOAN_IN", LOAN_OUT: "LOAN_OUT",
  INVESTOR_IN: "INVESTOR_IN", INVESTOR_OUT: "INVESTOR_OUT", DIVIDEND_IN: "DIVIDEND_IN", ADVANCE: "ADVANCE",
};

export default function Finance() {
  const { t } = useTranslation();
  const { toast } = useUI();
  const navigate = useNavigate();
  // Бухгалтер видит всё, но не пишет: кнопок, которые ответят 403, у него нет.
  const { isAccountant: readOnly } = useAuth();
  const base = readOnly ? "/acc" : "/admin";
  const [tab, setTabState] = useState(() => stored("financeTab", "home", TABS));
  const [form, setFormState] = useState(() => stored("financeForm", "pnl", ["pnl", "cash-flow", "balance"]));
  const [code, setCode] = useState(monthCode());
  const [home, setHome] = useState(null);
  const [failed, setFailed] = useState(false);
  const [kinds, setKinds] = useState([]);
  const [settings, setSettings] = useState(null);
  const [lock, setLock] = useState(null);
  const [revision, setRevision] = useState(0);
  const [drill, setDrill] = useState(null);
  const [op, setOp] = useState(null);          // {op} — правка, {preset} — новая
  const [card, setCard] = useState(null);      // {type, …} — документ из детализации
  const [openRow, setOpenRow] = useState(null); // строка «Настроек», открытая ссылкой с «Главного»
  const next = useLatest();
  const period = periodRange(code);
  const setTab = (v) => { setTabState(v); remember("financeTab", v); };
  const setForm = (v) => { setFormState(v); remember("financeForm", v); };
  const reload = () => setRevision((n) => n + 1);

  // Открываемся на месяце последнего чека: первого числа отчёт встречал бы
  // нулями и читался как «система пустая».
  useEffect(() => {
    api.get("/sales/receipts/", { params: { ordering: "-created_at", page_size: 1 } })
      .then((r) => {
        const last = (r.data.results || [])[0];
        if (last) setCode(monthCode(new Date(last.created_at)));
      })
      .catch(() => {});
    api.get("/finance/settings/").then((r) => setSettings(r.data)).catch(() => {});
    api.get("/finance/period/").then((r) => setLock(r.data)).catch(() => setLock({}));
    loadKinds();
    // Повторяющиеся траты: недостающие месяцы дописываются при входе.
    if (!readOnly) {
      api.post("/finance/recurring/run/", {})
        .then((r) => {
          if (r.data.created > 0) {
            toast(t("recurring.created", { n: r.data.created }));
            reload();
          }
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function loadKinds() {
    api.get("/finance/expense-kinds/").then((r) => setKinds(r.data.results || r.data)).catch(() => toast(t("common.error"), "error"));
  }
  function loadHome() {
    setFailed(false);
    api.get("/finance/home/", { params: period, signal: next() })
      .then((r) => setHome(r.data))
      .catch((e) => { if (!isCanceled(e)) setFailed(true); });
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (tab === "home") loadHome(); }, [code, revision, tab]);

  const fail = (e) => toast(apiError(e, t("common.error")), "error");
  // Строка детализации → документ. Чек, накладная, партии, операция и инвестор
  // открываются поверх; клиент, поставщик, касса, ведомость — своим экраном.
  async function openLink({ type, id }) {
    try {
      if (type === "receipt") setCard({ type, receipt: (await api.get(`/sales/receipts/${id}/`)).data });
      else if (type === "expense") {
        const e = (await api.get(`/finance/expense-entries/${id}/`)).data;
        if (e.is_payroll) return navigate(`${base}/payroll`);
        setOp({ op: {
          ...e, source: "expense", type: e.kind_role === "CAPEX" ? "INVESTMENT" : "EXPENSE", date: e.spent_at, cashless: e.is_cashless,
        } });
      } else if (type === "cash") {
        const e = id ? (await api.get(`/finance/cash/${id}/`)).data : null;
        if (!e || !OP_BY_ARTICLE[e.article]) return navigate(`${base}/cash`);
        setOp({ op: { ...e, source: "cash", type: OP_BY_ARTICLE[e.article], date: e.happened_on } });
      } else if (type === "payroll") navigate(`${base}/payroll`);
      else if (type === "client") navigate(`${base}/clients?client=${id}`);
      else if (type === "supplier") {
        if (!readOnly) navigate(`/admin/catalog?tab=supplies&supplier=${id}`);
      } else setCard({ type, id });
    } catch (e) {
      fail(e);
    }
    return undefined;
  }

  const ready = settings && lock;
  return (
    <>
      <div className="fin-head">
        <div>
          <h1>{t("nav.finance")}</h1>
          <p className="muted">{periodLabel(code)} · {t("fin3.allClickable")}</p>
        </div>
        <div className="fin-head-actions">
          <PeriodSelect value={code} onChange={setCode} />
          {!readOnly && <button type="button" className="secondary" onClick={() => setOp({ preset: { incoming: true } })}>+ {t("fin3.income")}</button>}
          {!readOnly && <button type="button" onClick={() => setOp({ preset: {} })}>+ {t("fin3.op.EXPENSE")}</button>}
        </div>
      </div>

      <Tabs id="finance" panel={false} className="tabs-line" label={t("nav.finance")} value={tab} onChange={(v) => { setOpenRow(null); setTab(v); }}
        tabs={TABS.map((key) => ({ key, label: t(`fin3.tab.${key}`) }))} />

      {tab === "home" && (failed ? <LoadError onRetry={loadHome} /> : !home ? <p className="muted">{t("common.loading")}</p> : (
        <HomeTab data={home} period={period} code={code} revision={revision} readOnly={readOnly} onChanged={reload}
          onOpenSupply={(id) => setCard({ type: "supply", id })} onOpenReceipt={(id) => openLink({ type: "receipt", id })} onOpenPerson={(id) => setCard({ type: "participant", id })}
          onOpenTax={() => { setOpenRow("tax"); setTabState("settings"); }}
          onDrill={(report, line) => setDrill({ report, line })}
          onReport={(f) => { setForm(f); setTab("reports"); }} />
      ))}
      {tab === "reports" && (
        <ReportsTab form={form} onForm={setForm} period={period} label={periodLabel(code)} revision={revision} readOnly={readOnly} onChanged={reload}
          onDrill={(report, line) => setDrill({ report, line })} />
      )}
      {tab === "operations" && (
        <OperationsTab period={period} revision={revision} kinds={kinds} onOpen={(row) => setOp({ op: row })} />
      )}
      {tab === "settings" && (ready ? (
        <SettingsTab settings={settings} onSettings={setSettings} lock={lock} onLock={setLock} kinds={kinds} period={period}
          openRow={openRow} readOnly={readOnly} onKinds={loadKinds} onChanged={reload}
          revision={revision} onOpenInvestor={(id) => setCard({ type: "participant", id })} />
      ) : <p className="muted">{t("common.loading")}</p>)}

      {drill && (
        <DrillPanel key={`${drill.report}/${drill.line}`} target={drill} period={period} reloadKey={revision}
          canOpen={(link) => !(readOnly && link.type === "supplier")} onClose={() => setDrill(null)} onOpenLink={openLink} />
      )}
      {card?.type === "receipt" && (
        <ReceiptCard receipt={card.receipt} onClose={() => setCard(null)}
          onChange={(r) => { setCard(r ? { type: "receipt", receipt: r } : null); reload(); }} />
      )}
      {card?.type === "supply" && <SupplyView id={card.id} readOnly={readOnly} onClose={() => setCard(null)} onChanged={reload} />}
      {card?.type === "material" && <LotMoneyModal id={card.id} onClose={() => setCard(null)} />}
      {card?.type === "participant" && (
        <InvestorCard id={card.id} readOnly={readOnly} reloadKey={revision} onClose={() => setCard(null)} onChanged={reload}
          onOpenSupply={(id) => setCard({ type: "supply", id })}
          onPay={(p) => setOp({ preset: { type: "INVESTOR_OUT", participant: p.id, amount: Number(p.totals.payable) > 0 ? p.totals.payable : "" } })} />
      )}
      {op && (
        <OperationModal threshold={settings?.capitalization_threshold} op={op.op} preset={op.preset} kinds={kinds} readOnly={readOnly} onKindsChanged={loadKinds}
          onClose={() => setOp(null)} onSaved={reload} />
      )}
    </>
  );
}
