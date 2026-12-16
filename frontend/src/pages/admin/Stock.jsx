import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import { useAuth } from "../../auth/AuthContext.jsx";
import Catalog from "./Catalog.jsx";
import Shelf from "../../components/Shelf.jsx";
import MaterialStock from "./MaterialStock.jsx";
import Supplies from "./Supplies.jsx";
import Supply from "../store/Supply.jsx";
import Tabs from "../../components/Tabs.jsx";

// «Склад» — четыре вкладки без вложенных (D-226). Редкое открывается изнутри:
// «Полка остатков» (D-200) — из «Материалов», «Остатки по месяцам» (складской
// лист из Excel) — из «Движения». Адреса прежние: ?tab=shelf, ?tab=sheet.
const INSIDE = { shelf: "materials", sheet: "movement" };

export default function Stock() {
  const { t } = useTranslation();
  const { seesMoney } = useAuth();
  const [params, setParams] = useSearchParams();
  const tabs = ["materials", "supplies", "movement", ...(seesMoney ? ["suppliers"] : [])];
  // Старая ссылка на карточку поставщика: ?tab=supplies&supplier=3.
  const raw = params.get("supplier") && seesMoney ? "suppliers" : params.get("tab");
  const view = tabs.includes(raw) || INSIDE[raw] ? raw : "materials";
  const setTab = (key) => setParams(key === "materials" ? {} : { tab: key }, { replace: true });
  const back = INSIDE[view] && (
    <button type="button" className="ghost fin-more" onClick={() => setTab(INSIDE[view])}>← {t(`stock3.tab.${INSIDE[view]}`)}</button>
  );

  return (
    <>
      <h1>{t("warehouse.title")}</h1>
      <Tabs id="stock" panel={false} className="tabs-line" label={t("warehouse.title")} value={INSIDE[view] || view} onChange={setTab}
        tabs={tabs.map((key) => ({ key, label: t(`stock3.tab.${key}`) }))} />
      {back}
      {view === "materials" && <Catalog embedded onShelf={() => setTab("shelf")} />}
      {view === "shelf" && <Shelf embedded />}
      {view === "supplies" && <Supplies key="docs" embedded view="docs" />}
      {view === "movement" && <Supply embedded onSheet={() => setTab("sheet")} />}
      {view === "sheet" && <MaterialStock embedded />}
      {view === "suppliers" && <Supplies key="suppliers" embedded view="suppliers" />}
    </>
  );
}
