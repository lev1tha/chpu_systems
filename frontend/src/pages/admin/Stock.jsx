import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import api from "../../api/api.js";
import { useAuth } from "../../auth/AuthContext.jsx";
import Catalog from "./Catalog.jsx";
import Shelf from "../../components/Shelf.jsx";
import MaterialStock from "./MaterialStock.jsx";
import StockJournal from "../../components/StockJournal.jsx";
import Supplies from "./Supplies.jsx";
import Tabs from "../../components/Tabs.jsx";

// «Склад» — один экран для администратора и складовщика (D-249); складовщику
// закупочные цены не приходят с сервера. Редкое открывается изнутри: «Полка
// остатков» (D-200) — из «Материалов», «Остатки по месяцам» — из «Истории».
// Адреса прежние: ?tab=shelf, ?tab=sheet, ?tab=movement.
const INSIDE = { shelf: "materials", sheet: "movement" };

export default function Stock() {
  const { t } = useTranslation();
  const { isAdmin, seesMoney } = useAuth();
  const [params, setParams] = useSearchParams();
  const tabs = ["materials", "supplies", "movement", ...(seesMoney ? ["suppliers"] : [])];
  // Старая ссылка на карточку поставщика: ?tab=supplies&supplier=3.
  const raw = params.get("supplier") && seesMoney ? "suppliers" : params.get("tab");
  const view = tabs.includes(raw) || (INSIDE[raw] && (raw !== "sheet" || seesMoney)) ? raw : "materials";
  const setTab = (key) => setParams(key === "materials" ? {} : { tab: key }, { replace: true });

  // Приходы складовщика ждут цену или ответ «чьи деньги» — видно с любой вкладки.
  const [todo, setTodo] = useState(0);
  const loadTodo = useCallback(() => {
    if (isAdmin) api.get("/warehouse/supplies/", { params: { todo: 1, page_size: 1 } }).then((r) => setTodo(r.data.count || 0)).catch(() => {});
  }, [isAdmin]);
  useEffect(loadTodo, [loadTodo]);

  return (
    <>
      <h1>{t("warehouse.title")}</h1>
      <Tabs id="stock" panel={false} className="tabs-line" label={t("warehouse.title")} value={INSIDE[view] || view} onChange={setTab}
        tabs={tabs.map((key) => ({
          key,
          label: key === "supplies" && todo ? <>{t("stock3.tab.supplies")} <span className="badge red" title={t("stock4.todo")}>{todo}</span></> : t(`stock3.tab.${key}`),
        }))} />
      {INSIDE[view] && <button type="button" className="ghost fin-more" onClick={() => setTab(INSIDE[view])}>← {t(`stock3.tab.${INSIDE[view]}`)}</button>}
      {view === "materials" && <Catalog onShelf={() => setTab("shelf")} onHistory={(id) => setParams({ tab: "movement", material: String(id) })} onChanged={loadTodo} />}
      {view === "shelf" && <Shelf embedded />}
      {view === "supplies" && <Supplies key="docs" view="docs" onChanged={loadTodo} />}
      {view === "movement" && (
        <>
          {seesMoney && <div className="mat-bar"><button type="button" className="pill" onClick={() => setTab("sheet")}>{t("warehouse.tabSheet")}</button></div>}
          <StockJournal materialId={params.get("material") || ""} />
        </>
      )}
      {view === "sheet" && <MaterialStock embedded />}
      {view === "suppliers" && <Supplies key="suppliers" view="suppliers" />}
    </>
  );
}
