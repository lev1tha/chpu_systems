import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import api from "../../api/api.js";
import { apiError } from "../../api/errors.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import AddToOrderModal from "../../components/AddToOrderModal.jsx";
import AuditJournal from "../../components/AuditJournal.jsx";
import BulkPayModal from "../../components/BulkPayModal.jsx";
import ClientPicker from "../../components/ClientPicker.jsx";
import EditReceiptModal from "../../components/EditReceiptModal.jsx";
import RefundModal from "../../components/RefundModal.jsx";
import GiveChangeModal from "../../components/GiveChangeModal.jsx";
import Icon from "../../components/Icon.jsx";
import LoadError from "../../components/LoadError.jsx";
import Pager, { usePage } from "../../components/Pager.jsx";
import PayDebtModal from "../../components/PayDebtModal.jsx";
import PrintDocs from "../../components/PrintDocs.jsx";
import ReceiptCard from "../../components/ReceiptCard.jsx";
import { FulfillmentBadge, PaymentBadge, WarrantyBadge } from "../../components/StatusBadge.jsx";
import Tabs, { tabPanel } from "../../components/Tabs.jsx";
import { useUI } from "../../components/UIProvider.jsx";
import { isCanceled, useLatest } from "../../utils/latest.js";
import { receiptRuled, rulesLabel } from "../../utils/pricingRules.js";
import { formatDate, formatDateTime, formatMoney, formatTime } from "../../utils/format.js";
import { downloadFile } from "../../utils/download.js";

const som = (n) => formatMoney(n);

function ReceiptsTab() {
  const { t } = useTranslation();
  const { toast, confirm } = useUI();
  const navigate = useNavigate();
  const { isAdmin, isAccountant, seesMoney } = useAuth();
  // Бухгалтер только смотрит: сервер его записи не примет, и показывать кнопки,
  // которые гарантированно ответят 403, — это обещать то, чего нет.
  const readOnly = isAccountant;
  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(0);
  const [listError, setListError] = useState(false);
  const [stats, setStats] = useState(null);
  const [method, setMethod] = useState("");
  const [pstatus, setPstatus] = useState("");
  const [search, setSearch] = useState("");
  // Фильтр по клиенту и по датам ЕГО заказов: «покажи всё, что Тахир заказывал
  // в июле» — через поиск по строке это не спрашивается, поиск ищет одно слово.
  const [client, setClient] = useState("");
  const [clientLabel, setClientLabel] = useState(null);
  const [menuFor, setMenuFor] = useState(null);
  // Вид списка: «по клиентам» (по умолчанию, 2026-12-18) или «списком».
  const [view, setView] = useState(() => {
    try { return localStorage.getItem("receipts-view") || "people"; } catch { return "people"; }
  });
  const [groups, setGroups] = useState([]);
  // Раскрытые люди: ключ (id клиента или «none») → его чеки (null — грузятся).
  const [openPeople, setOpenPeople] = useState({});
  const [payingPerson, setPayingPerson] = useState(null);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  // «Кому мы должны отдать сдачу» — рабочий список кассира.
  const [onlyChange, setOnlyChange] = useState(false);
  // На телефоне фильтры свёрнуты под кнопку «Фильтры» (RU-N26): до первого
  // чека было десять блоков. На широком экране кнопки нет, фильтры видны.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilters = [method, pstatus, client, dateFrom, dateTo, onlyChange].filter(Boolean).length;
  const [advancingId, setAdvancingId] = useState(null);
  const [paying, setPaying] = useState(null);
  const [givingChange, setGivingChange] = useState(null);
  const [editing, setEditing] = useState(null);
  const [adding, setAdding] = useState(null);
  const [refunding, setRefunding] = useState(null);
  // Открытая карточка заказа: состав с размерами деталей, оплаты, выдача по
  // позициям, списание долга. Щелчок по строке таблицы или кнопка «Открыть».
  const [open, setOpen] = useState(null);
  // Заказ, по которому открыты печатные формы (чек / накладная / счёт).
  const [printing, setPrinting] = useState(null);
  const [sort, setSort] = useState({ key: "_debt", dir: "desc" });

  const filtered = method || pstatus || search || client || dateFrom || dateTo || onlyChange;
  // Поиск и фильтры шлют запрос на каждое нажатие — побеждает последний; смена
  // фильтра или сортировки возвращает на первую страницу.
  const nextList = useLatest();
  const nextStats = useLatest();
  const filterKey = JSON.stringify([method, pstatus, search, client, dateFrom, dateTo, onlyChange, sort, view]);
  const [page, setPage] = usePage(filterKey);

  function resetFilters() {
    setMethod(""); setPstatus(""); setSearch("");
    setClient(""); setClientLabel(null); setDateFrom(""); setDateTo(""); setOnlyChange(false);
  }

  useEffect(() => {
    try { localStorage.setItem("receipts-view", view); } catch { /* не сохранилось — не страшно */ }
  }, [view]);

  // Меню «Ещё» закрывается щелчком мимо и клавишей Esc.
  useEffect(() => {
    if (menuFor == null) return undefined;
    const close = () => setMenuFor(null);
    const onKey = (e) => e.key === "Escape" && close();
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("click", close); document.removeEventListener("keydown", onKey); };
  }, [menuFor]);

  function orderingParam() {
    // Вторичная сортировка по дате (кроме случая, когда уже сортируем по дате).
    const tail = sort.key !== "created_at" ? ",-created_at" : "";
    return (sort.dir === "desc" ? "-" : "") + sort.key + tail;
  }

  function onSort(key) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === "desc" ? "asc" : "desc" } : { key, dir: "desc" }));
  }

  // Фильтры списка — одни для страницы, плиток и выгрузки CSV.
  function listParams() {
    const params = {};
    if (method) params.payment_method = method;
    if (pstatus) params.payment_status = pstatus;
    if (search) params.search = search;
    if (client) params.client = client;
    if (dateFrom) params.date_from = dateFrom;
    if (dateTo) params.date_to = dateTo;
    if (onlyChange) params.has_change = "1";
    return params;
  }

  // CSV «Чеки со строками» (волна 2): те же фильтры и сортировка, все страницы.
  function exportCsv() {
    downloadFile("/sales/receipts/export/", { ...listParams(), ordering: orderingParam() }, "cheki.csv").catch((e) =>
      toast(apiError(e, t("common.error")), "error")
    );
  }

  const PEOPLE_SORT = { _debt: "debt", created_at: "last", total_price: "total" };
  const personKey = (g) => (g.client == null ? "none" : String(g.client));

  function loadPerson(key) {
    setOpenPeople((o) => ({ ...o, [key]: o[key] || null }));
    api
      .get("/sales/receipts/", {
        params: {
          ...listParams(),
          ...(key === "none" ? { no_client: "1" } : { client: key }),
          ordering: "-created_at",
          page_size: 100,
        },
      })
      .then((r) => setOpenPeople((o) => (key in o ? { ...o, [key]: r.data.results } : o)))
      .catch((e) => {
        if (!isCanceled(e)) toast(apiError(e, t("common.loadFailed")), "error");
      });
  }

  function togglePerson(key) {
    if (key in openPeople) {
      setOpenPeople((o) => {
        const next = { ...o };
        delete next[key];
        return next;
      });
    } else loadPerson(key);
  }

  function load() {
    const params = listParams();
    if (view === "people") {
      api
        .get("/sales/receipts/by-client/", {
          params: { ...params, sort: PEOPLE_SORT[sort.key] || "debt", ...(page > 1 ? { page } : {}) },
          signal: nextList(),
        })
        .then((r) => {
          setGroups(r.data.results);
          setCount(r.data.count ?? r.data.results.length);
          setListError(false);
          // Раскрытых людей обновляем вместе со списком: после оплаты или
          // «→ Готово» их чеки должны показать новое состояние.
          Object.keys(openPeople).forEach(loadPerson);
        })
        .catch((e) => {
          if (isCanceled(e)) return;
          if (e.response?.status === 404 && page > 1) return setPage(1);
          setListError(true);
          toast(apiError(e, t("common.loadFailed")), "error");
        });
    }
    if (view === "list") api
      .get("/sales/receipts/", {
        params: { ...params, ordering: orderingParam(), ...(page > 1 ? { page } : {}) },
        signal: nextList(),
      })
      .then((r) => {
        setRows(r.data.results);
        setCount(r.data.count ?? r.data.results.length);
        setListError(false);
      })
      .catch((e) => {
        if (isCanceled(e)) return;
        if (e.response?.status === 404 && page > 1) return setPage(1);
        setListError(true);
        toast(apiError(e, t("common.loadFailed")), "error");
      });
    // Плитки сверху считаются по ТЕМ ЖЕ фильтрам (и не зависят от страницы):
    // иначе «Долг» показывал бы общий долг цеха под отфильтрованным списком
    // одного клиента, а «Всего» — число строк на странице.
    api
      .get("/sales/receipts/stats/", { params, signal: nextStats() })
      .then((r) => setStats(r.data))
      .catch((e) => {
        if (!isCanceled(e)) setStats(null);
      });
  }

  const nextShort = (s) => (s === "PROCESSING" ? t("receipts.toReady") : t("receipts.toIssued"));

  // Шаг назад по производству. Нужен только для ошибочного нажатия: вперёд
  // заказ идёт сам, а назад его возвращают, когда готовность или выдачу
  // отметили раньше времени. Из «Готовится» назад некуда — кнопки там нет.
  const PREV = { ISSUED: "READY", PARTIALLY_ISSUED: "READY", READY: "PROCESSING" };
  const backShort = (s) =>
    PREV[s] === "READY" ? t("receipts.toReady") : t("receipts.toProcessing");

  async function move(r, status, e) {
    e?.stopPropagation();
    setAdvancingId(r.id);
    try {
      await api.post(`/sales/receipts/${r.id}/set-fulfillment/`, { status });
      load();
      toast(t("receipts.statusUpdated"));
    } catch (err) {
      toast(err?.response?.data?.detail || t("common.error"), "error");
    } finally {
      setAdvancingId(null);
    }
  }

  const advance = (r, e) =>
    move(r, r.fulfillment_status === "PROCESSING" ? "READY" : "ISSUED", e);
  // Откат из «Выдан частично» снимает отметки «выдано» по всем позициям — это
  // история выдачи, поэтому спрашиваем.
  const rollback = async (r, e) => {
    e?.stopPropagation();
    if (r.fulfillment_status === "PARTIALLY_ISSUED" && !(await confirm(t("issue.rollbackAsk")))) return;
    return move(r, PREV[r.fulfillment_status], e);
  };

  // Удаление — не возврат: возврат клиент принёс обратно, и в отчётах он обязан
  // остаться; удаление — это «такого заказа не было». Поэтому и текст
  // подтверждения перечисляет последствия, а не спрашивает «уверены?».
  // Возвращать есть что, пока чек не отменён и не возвращён целиком.
  const canRefund = (r) =>
    !["REFUNDED", "CANCELLED"].includes(r.payment_status) &&
    r.status !== "CANCELLED" &&
    (r.items || []).some((i) => !i.is_returned);
  // Дозаказ — то же правило, что у складовщика: нельзя в возвращённый и
  // отменённый. Выданный отклоняет сервер («оформите новый»), и это правильное
  // место: правило одно, а экранов с дозаказом теперь два.
  const canAdd = (r) => r.payment_status !== "REFUNDED" && r.status !== "CANCELLED";

  async function removeReceipt(r, e) {
    e?.stopPropagation();
    const ok = await confirm(
      t("receipts.deleteConfirm", { number: r.order_number, total: som(r.total_price) }),
    );
    if (!ok) return;
    try {
      await api.delete(`/sales/receipts/${r.id}/`);
      load();
      toast(t("receipts.deleted"));
    } catch (err) {
      toast(err.response?.data?.detail || t("common.error"), "error");
    }
  }

  async function undoPay(r, e) {
    e?.stopPropagation();
    if (!(await confirm(t("receipts.confirmUnpay")))) return;
    try {
      await api.post(`/sales/receipts/${r.id}/unpay/`, {});
      load();
      toast(t("receipts.unpayDone"));
    } catch (err) {
      toast(err.response?.data?.detail || t("common.error"), "error");
    }
  }

  useEffect(() => {
    const id = setTimeout(load, 250);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, page]);

  // Чеки — карточками, а не таблицей в десять колонок (2026-12-18, просьба
  // владельца: «удобнее смотреть и искать человека»). Слева — кто: имя,
  // телефон, инициалы; нажатие на имя оставляет в списке только его заказы.
  // Частые действия видны сразу, редкие — в «Ещё».
  const initials = (name) =>
    (name || "?").replace(/ОсОО|ОСОО|ИП|[«»"]/g, "").trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
  const whatSold = (r) => {
    const names = [...new Set((r.items || []).map((i) => i.material_name || i.service_name).filter(Boolean))];
    return names.length > 3 ? `${names.slice(0, 3).join(", ")} +${names.length - 3}` : names.join(", ");
  };
  const pickClient = (r, e) => {
    e.stopPropagation();
    if (!r.client) return;
    setClient(String(r.client));
    setClientLabel({ name: r.client_name, phone: r.client_phone });
  };

  function moreMenu(r) {
    const items = [];
    if (!readOnly) items.push({ key: "repeat", icon: "undo", label: t("receipts.repeat"), run: () => navigate(`/admin?repeat=${r.id}`) });
    if (isAdmin) {
      items.push({ key: "edit", icon: "pencil", label: t("receipts.edit"), run: () => setEditing(r) });
      if (canAdd(r)) items.push({ key: "add", icon: "plus", label: t("receipts.addBtn"), run: () => setAdding(r) });
      if (canRefund(r)) items.push({ key: "refund", icon: "undo", label: t("receipts.refundBtn"), run: () => setRefunding(r) });
    }
    const canUndo =
      !readOnly &&
      (r.payment_status === "PAID" || Number(r.amount_paid) > 0) &&
      !["REFUNDED", "PARTIALLY_REFUNDED"].includes(r.payment_status) &&
      r.status !== "CANCELLED";
    if (canUndo) items.push({ key: "unpay", icon: "undo", label: t("receipts.unpay"), run: (e) => undoPay(r, e) });
    if (isAdmin) items.push({ key: "delete", icon: "trash", label: t("receipts.delete"), run: (e) => removeReceipt(r, e), danger: true });
    if (!items.length) return null;
    const isOpen = menuFor === r.id;
    return (
      <div className="rl-more">
        <button
          type="button"
          className="secondary rl-btn"
          aria-expanded={isOpen}
          aria-label={t("receipts.moreActions")}
          onClick={(e) => { e.stopPropagation(); setMenuFor(isOpen ? null : r.id); }}
        >
          <Icon name="more" size={16} /> {t("receipts.more")}
        </button>
        {isOpen && (
          <div className="rl-menu" role="menu" onClick={(e) => e.stopPropagation()}>
            {items.map((it) => (
              <button
                key={it.key}
                type="button"
                role="menuitem"
                className={it.danger ? "danger-item" : ""}
                onClick={(e) => { setMenuFor(null); it.run(e); }}
              >
                <Icon name={it.icon} size={15} /> {it.label}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  function receiptRow(r) {
    const hasDebt = Number(r.debt) > 0;
    const due = Math.round(Number(r.change_due) || 0);
    const d = new Date(r.created_at);
    const what = r.title || whatSold(r);
    const tone = hasDebt ? " rl-debt" : r.payment_status === "REFUNDED" || r.status === "CANCELLED" ? " rl-off" : "";
    return (
      <article key={r.id} className={`rl${tone}`} onClick={() => setOpen(r)}>
        <div className="rl-who">
          <span className={`rl-av${r.client ? "" : " none"}`}>{r.client ? initials(r.client_name) : "—"}</span>
          <div className="rl-who-text">
            {r.client ? (
              <button type="button" className="rl-name" onClick={(e) => pickClient(r, e)} title={t("receipts.clientOrders")}>
                {r.client_name}
              </button>
            ) : (
              <span className="rl-name none">{r.buyer_name || t("receipts.noClient")}</span>
            )}
            <div className="rl-sub">
              {r.client_phone && <span className="rl-phone">{r.client_phone}</span>}
              <span>№{r.order_number ?? "—"}</span>
              <span>{formatDate(d)} {formatTime(d)}</span>
            </div>
          </div>
        </div>

        <div className="rl-what">
          <div className="rl-what-main">{what || "—"}</div>
          <div className="rl-sub">
            <span>{t(`checkout.${r.payment_method.toLowerCase()}`)}</span>
            {r.cashier_name && <span>{t("receipts.cashierShort")} {r.cashier_name}</span>}
            {r.is_warranty && <WarrantyBadge />}
          </div>
        </div>

        <div className="rl-state">
          <PaymentBadge status={r.payment_status} />
          {r.has_service && (
            <div className="rl-flow">
              <FulfillmentBadge status={r.fulfillment_status} />
              {PREV[r.fulfillment_status] && !readOnly && (
                <button
                  type="button"
                  className="ghost rl-step"
                  disabled={advancingId === r.id}
                  onClick={(e) => rollback(r, e)}
                  title={t("receipts.rollbackTitle")}
                >
                  ← {backShort(r.fulfillment_status)}
                </button>
              )}
              {r.fulfillment_status !== "ISSUED" && !readOnly && (
                <button
                  type="button"
                  className="secondary rl-step"
                  disabled={advancingId === r.id}
                  onClick={(e) => advance(r, e)}
                >
                  → {nextShort(r.fulfillment_status)}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="rl-money">
          <div className="rl-total">{som(r.total_price)}</div>
          {receiptRuled(r) && (
            <div className="rl-sub"><s>{som(r.catalog_total)}</s> · {rulesLabel(r, t)}</div>
          )}
          {seesMoney && r.margin != null && (
            <div className="rl-sub">
              {t("receipts.margin")} <b style={{ color: Number(r.margin) < 0 ? "var(--danger-ink)" : undefined }}>{som(r.margin)}</b>
            </div>
          )}
          {hasDebt && (
            <div className="rl-due debt">
              {t("receipts.debt")} {som(r.debt)}
              {!readOnly && (
                <button type="button" className="rl-btn" onClick={(e) => { e.stopPropagation(); setPaying(r); }}>
                  {t("receipts.pay")}
                </button>
              )}
            </div>
          )}
          {due > 0 && (
            <div className="rl-due change">
              {t("receipts.change")} {som(due)}
              {!readOnly && isAdmin && (
                <button type="button" className="secondary rl-btn" onClick={(e) => { e.stopPropagation(); setGivingChange(r); }}>
                  {t("receipts.changeGive")}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="rl-acts">
          <button
            type="button"
            className="secondary rl-btn"
            onClick={(e) => { e.stopPropagation(); setOpen(r); }}
            aria-label={t("receiptsV2.openCard", { number: r.order_number })}
          >
            <Icon name="arrow-right" size={15} /> {t("receiptsV2.open")}
          </button>
          <button
            type="button"
            className="secondary rl-btn"
            onClick={(e) => { e.stopPropagation(); setPrinting(r); }}
            title={t("print.title")}
          >
            <Icon name="printer" size={15} /> {t("print.print")}
          </button>
          {moreMenu(r)}
        </div>
      </article>
    );
  }

  // Чек внутри раскрытого человека: кто — уже в шапке группы, поэтому здесь
  // номер, что заказали, статусы, деньги и действия.
  function personReceipt(r) {
    const hasDebt = Number(r.debt) > 0;
    const due = Math.round(Number(r.change_due) || 0);
    const d = new Date(r.created_at);
    return (
      <div key={r.id} className={`pr${hasDebt ? " pr-debt" : ""}`} onClick={() => setOpen(r)}>
        <div className="pr-no">№{r.order_number ?? "—"}</div>
        <div className="pr-what">
          <div className="pr-what-main">{r.title || whatSold(r) || "—"}</div>
          <div className="rl-sub">
            <span>{formatDate(d)} {formatTime(d)}</span>
            <span>{t(`checkout.${r.payment_method.toLowerCase()}`)}</span>
            {r.cashier_name && <span>{t("receipts.cashierShort")} {r.cashier_name}</span>}
          </div>
        </div>
        <div className="pr-state">
          <PaymentBadge status={r.payment_status} />
          {r.has_service && <FulfillmentBadge status={r.fulfillment_status} />}
          {r.has_service && r.fulfillment_status !== "ISSUED" && !readOnly && (
            <button
              type="button"
              className="secondary rl-step"
              disabled={advancingId === r.id}
              onClick={(e) => advance(r, e)}
            >
              → {nextShort(r.fulfillment_status)}
            </button>
          )}
        </div>
        <div className="pr-money">
          <div className="rl-total">{som(r.total_price)}</div>
          {hasDebt && <div className="rl-due debt">{t("receipts.debt")} {som(r.debt)}</div>}
          {due > 0 && <div className="rl-due change">{t("receipts.change")} {som(due)}</div>}
        </div>
        <div className="pr-acts">
          {hasDebt && !readOnly && (
            <button type="button" className="rl-btn" onClick={(e) => { e.stopPropagation(); setPaying(r); }}>
              {t("receipts.pay")}
            </button>
          )}
          {due > 0 && !readOnly && isAdmin && (
            <button type="button" className="secondary rl-btn" onClick={(e) => { e.stopPropagation(); setGivingChange(r); }}>
              {t("receipts.changeGive")}
            </button>
          )}
          <button
            type="button"
            className="secondary rl-btn"
            onClick={(e) => { e.stopPropagation(); setPrinting(r); }}
            aria-label={t("print.title")}
          >
            <Icon name="printer" size={15} /> <span className="pr-label">{t("print.print")}</span>
          </button>
          {moreMenu(r)}
        </div>
      </div>
    );
  }

  function personGroup(g) {
    const key = personKey(g);
    const isOpen = key in openPeople;
    const list = openPeople[key];
    const debt = Number(g.debt) || 0;
    const last = new Date(g.last_at);
    return (
      <section key={key} className={`pg${isOpen ? " open" : ""}${debt > 0 ? " pg-debt" : ""}`}>
        <button
          type="button"
          className="pg-head"
          aria-expanded={isOpen}
          onClick={() => togglePerson(key)}
        >
          <span className={`rl-av${g.client == null ? " none" : g.is_company ? " org" : ""}`}>
            {g.client == null ? "—" : initials(g.name)}
          </span>
          <span className="pg-who">
            <span className="pg-name">{g.client == null ? t("receipts.noClient") : g.name}</span>
            <span className="rl-sub">
              {g.phone && <span className="rl-phone">{g.phone}</span>}
              <span>{t("receipts.lastOrder", { date: formatDate(last) })}</span>
            </span>
          </span>
          <span className="pg-stat pg-hide-s pg-count">
            <small>{t("receipts.receiptsShort")}</small>
            <b>{g.receipts}</b>
          </span>
          <span className="pg-stat pg-hide-s">
            <small>{t("receipts.boughtFor")}</small>
            <b>{som(g.total)}</b>
          </span>
          <span className="pg-stat">
            <small>{t("receipts.debt")}</small>
            <b className={debt > 0 ? "pg-debt-sum" : "pg-none"}>{debt > 0 ? som(debt) : t("receipts.noDebt")}</b>
          </span>
          <Icon name="chevron-down" size={20} className="pg-chev" />
        </button>
        {isOpen && (
          <div className="pg-body">
            {list == null ? (
              <p className="muted pg-loading" role="status">{t("common.loading")}</p>
            ) : (
              list.map(personReceipt)
            )}
            {g.client != null && (
              <div className="pg-foot">
                {debt > 0 && isAdmin && (
                  <button type="button" onClick={() => setPayingPerson({ id: g.client, display_name: g.name })}>
                    {t("receipts.payAllDebt", { sum: som(debt) })}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary"
                  onClick={() => { setView("list"); setClient(String(g.client)); setClientLabel({ name: g.name, phone: g.phone }); }}
                >
                  {t("receipts.onlyThisClient")}
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    );
  }

  const SORTS = [
    { key: "_debt", dir: "desc", label: t("receipts.sortDebt") },
    { key: "created_at", dir: "desc", label: t("receipts.sortNew") },
    { key: "total_price", dir: "desc", label: t("receipts.sortTotal") },
  ];

  return (
    <>
      {stats && (
        <div className="stat-grid" style={{ marginBottom: 16 }}>
          <div className="stat"><div className="label">{t("receipts.statTotal")}</div><div className="value">{stats.total}</div></div>
          <div className="stat"><div className="label">{t("receipts.statWorking")}</div><div className="value">{stats.working}</div></div>
          <div className="stat"><div className="label">{t("receipts.statReady")}</div><div className="value">{stats.ready}</div></div>
          {/* Долг по ЗАКАЗАМ (с фильтрами списка): входящие долги до переезда
              сюда не входят, весь долг клиентов — в «Клиентах» (RU-N5). */}
          <div className="stat">
            <div className="label">{t("receipts.debtOrders")}</div>
            <div className="value" style={Number(stats.debt) > 0 ? { color: "var(--danger-ink)" } : undefined}>
              {som(stats.debt)}
            </div>
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              <button
                type="button" className="ghost" style={{ paddingLeft: 0, height: "auto", fontSize: 12, display: "block" }}
                onClick={() => navigate("/admin/clients")}
              >
                {t("receipts.debtAllInClients")}
              </button>
            </div>
          </div>
          {/* Сдача — сколько цех должен клиентам. Стоит рядом с долгом: это две
              стороны одного вопроса «кто кому остался должен». */}
          <div className="stat">
            <div className="label">{t("receipts.statChange")}</div>
            <div
              className="value"
              style={Number(stats.change_due) > 0 ? { color: "var(--accent-ink)" } : undefined}
            >
              {som(stats.change_due)}
            </div>
          </div>
        </div>
      )}
      <div className="toolbar">
        <input
          className="search"
          type="search"
          aria-label={t("receiptsV2.searchPh")}
          placeholder={t("receiptsV2.searchPh")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button
          type="button"
          className="secondary filters-toggle"
          aria-expanded={filtersOpen}
          aria-controls="receipts-filters"
          onClick={() => setFiltersOpen((v) => !v)}
        >
          {t("receipts.filtersBtn")}{activeFilters ? ` · ${activeFilters}` : ""}
        </button>
        <div id="receipts-filters" className={`filters-more${filtersOpen ? " open" : ""}`}>
        <select aria-label={t("receipts.method")} value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="">{t("receipts.method")}: {t("common.all")}</option>
          <option value="CASH">{t("checkout.cash")}</option>
          <option value="MBANK">{t("checkout.mbank")}</option>
          <option value="DEMIRBANK">{t("checkout.demirbank")}</option>
          <option value="INVOICE">{t("checkout.invoice")}</option>
          <option value="ONLINE">{t("checkout.online")}</option>
        </select>
        <select aria-label={t("receipts.status")} value={pstatus} onChange={(e) => setPstatus(e.target.value)}>
          <option value="">{t("receipts.status")}: {t("common.all")}</option>
          {["PENDING", "PAID", "REFUNDED", "PARTIALLY_REFUNDED"].map((s) => (
            <option key={s} value={s}>
              {t(`payment.${s}`)}
            </option>
          ))}
        </select>
        {/* Клиент — поиском по серверу: раньше это был <select> с первыми 25
            клиентами, и остальных в фильтре просто не было. */}
        <ClientPicker
          value={client}
          noneLabel={`${t("checkout.client")}: ${t("common.all")}`}
          onChange={(id) => { setClient(id === "" ? "" : String(id)); setClientLabel(null); }}
          aria-label={t("checkout.client")}
        />
        {/* Даты подписаны прямо в поле: без подписи два одинаковых календаря
            рядом не читаются — непонятно, где «с», а где «по». */}
        {/* Оба календаря — одной неразрывной парой: поодиночке «С» оставалось в
            первой строке, а «По» падало во вторую. */}
        <div className="row" style={{ gap: 8, margin: 0, flexWrap: "nowrap" }}>
          <label className="filter-date">
            <span>{t("dashboard.from")}</span>
            <input type="date" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value)} />
          </label>
          <label className="filter-date">
            <span>{t("dashboard.to")}</span>
            <input type="date" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value)} />
          </label>
        </div>
        <button
          className={onlyChange ? "" : "secondary"}
          aria-pressed={onlyChange}
          onClick={() => setOnlyChange((v) => !v)}
        >
          {t("receipts.onlyChange")}
        </button>
        {filtered && (
          <button className="ghost" onClick={resetFilters}>
            {t("common.reset")}
          </button>
        )}
        <button className="secondary" onClick={exportCsv}>{t("clients.exportCsv")}</button>
        </div>
      </div>
      {client && view === "list" && (
        <div className="rl-person">
          <span className="rl-av">{initials(clientLabel?.name || rows[0]?.client_name)}</span>
          <div>
            <div className="rl-person-name">{clientLabel?.name || rows[0]?.client_name || "…"}</div>
            <div className="rl-sub">
              {(clientLabel?.phone || rows[0]?.client_phone) && <span>{clientLabel?.phone || rows[0]?.client_phone}</span>}
              <span>{t("receipts.ordersCount", { count })}</span>
              {stats && Number(stats.debt) > 0 && <span className="rl-person-debt">{t("receipts.debt")} {som(stats.debt)}</span>}
            </div>
          </div>
          <span className="spacer" />
          <button type="button" className="secondary" onClick={() => { setClient(""); setClientLabel(null); }}>
            {t("receipts.allClients")}
          </button>
        </div>
      )}
      <div className="rl-bar">
        <div className="tabs rl-view" role="group" aria-label={t("receipts.viewLabel")}>
          <button type="button" className={view === "people" ? "active" : ""} aria-pressed={view === "people"} onClick={() => setView("people")}>
            <Icon name="users" size={16} /> {t("receipts.viewPeople")}
          </button>
          <button type="button" className={view === "list" ? "active" : ""} aria-pressed={view === "list"} onClick={() => setView("list")}>
            <Icon name="receipt" size={16} /> {t("receipts.viewList")}
          </button>
        </div>
        <span className="muted rl-found">{view === "people" ? t("receipts.foundPeople", { count }) : t("receipts.found", { count })}</span>
        <span className="spacer" />
        <label className="rl-sort">
          <span>{t("common.sortBy")}</span>
          <select
            value={`${sort.key}:${sort.dir}`}
            onChange={(e) => { const [key, dir] = e.target.value.split(":"); setSort({ key, dir }); }}
          >
            {SORTS.map((o) => (
              <option key={o.key} value={`${o.key}:${o.dir}`}>{o.label}</option>
            ))}
          </select>
        </label>
      </div>
      {view === "people" ? (
        listError && !groups.length ? (
          <LoadError onRetry={load} />
        ) : groups.length ? (
          <div className="pg-list">{groups.map(personGroup)}</div>
        ) : (
          <div className="empty-state">
            <p>{t("common.empty")}</p>
            {filtered && <button className="secondary" onClick={resetFilters}>{t("common.resetFilters")}</button>}
          </div>
        )
      ) : listError && !rows.length ? (
        <LoadError onRetry={load} />
      ) : rows.length ? (
        <div className="rl-list">
          {rows.map(receiptRow)}
        </div>
      ) : (
        <div className="empty-state">
          <p>{t("common.empty")}</p>
          {filtered && <button className="secondary" onClick={resetFilters}>{t("common.resetFilters")}</button>}
        </div>
      )}
      <Pager page={page} count={count} onPage={setPage} />

      {paying && (
        <PayDebtModal
          receipt={paying}
          onClose={() => setPaying(null)}
          onPaid={() => { setPaying(null); load(); }}
        />
      )}

      {givingChange && (
        <GiveChangeModal
          receipt={givingChange}
          onClose={() => setGivingChange(null)}
          onGiven={() => { setGivingChange(null); load(); }}
        />
      )}

      {payingPerson && (
        <BulkPayModal
          client={payingPerson}
          onClose={() => setPayingPerson(null)}
          onPaid={() => { setPayingPerson(null); load(); }}
        />
      )}

      {printing && <PrintDocs receipt={printing} onClose={() => setPrinting(null)} />}

      {open && (
        <ReceiptCard
          receipt={open}
          onClose={() => setOpen(null)}
          onChange={(data) => {
            setOpen(data);
            load();
          }}
        />
      )}

      {editing && (
        <EditReceiptModal
          receipt={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load(); }}
        />
      )}

      {adding && (
        <AddToOrderModal
          receiptId={adding.id}
          receipt={adding}
          onClose={() => setAdding(null)}
          onAdded={() => { setAdding(null); load(); }}
        />
      )}

      {refunding && (
        <RefundModal
          receipt={refunding}
          onClose={() => setRefunding(null)}
          onDone={() => { setRefunding(null); load(); }}
        />
      )}
    </>
  );
}

export default function Receipts() {
  const { t } = useTranslation();
  const [tab, setTab] = useState("receipts");

  return (
    <>
      <h1>{t("receipts.title")}</h1>
      <Tabs
        id="receipts"
        label={t("receipts.title")}
        value={tab}
        onChange={setTab}
        tabs={[
          { key: "receipts", label: t("receipts.title") },
          { key: "audit", label: t("nav.audit") },
        ]}
      />
      <div {...tabPanel("receipts", tab)}>
        {tab === "receipts" ? <ReceiptsTab /> : <AuditJournal />}
      </div>
    </>
  );
}
