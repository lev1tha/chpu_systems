/**
 * Лента «История» — журнал складских операций.
 *
 * Показывает ВСЕ движения вперемешку по дате: приход, продажу, возврат,
 * списание, инвентаризацию. Продаж больше всего (каждая товарная строка чека —
 * запись), поэтому фильтр по типу стоит первым в панели: без него лента за
 * месяц работы состоит в основном из продаж.
 *
 * Месяц по умолчанию НЕ выбран. Поставки вносят задним числом, и лента,
 * обрезанная текущим месяцем, прятала бы приход ровно в момент его ввода.
 */
import { formatDate, formatMoney, formatNumber } from "../utils/format.js";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import { useAuth } from "../auth/AuthContext.jsx";
import { downloadFile } from "../utils/download.js";
import DataTable from "./DataTable.jsx";
import MonthPicker from "./MonthPicker.jsx";
import Field from "./Field.jsx";
import { useUI } from "./UIProvider.jsx";

const TYPES = ["SUPPLY", "SALE", "RETURN", "WRITE_OFF", "ADJUSTMENT", "CORRECTION", "TRANSFER"];

/** Куда ушло или откуда пришло — одной фразой: заказ и клиент у продажи,
 *  поставщик и размеры у прихода, причина у остального. */
export function moveText(row, t) {
  const text = row.reason || "";
  const order = row.order_number ? t("stock4.order", { n: row.order_number }) : "";
  if (row.type === "SALE" || row.type === "RETURN") return [order, row.client_name].filter(Boolean).join(" · ") || text;
  if (row.type === "SUPPLY") return [row.supplier_name, text.replace(/^Поступление:\s*/, "")].filter(Boolean).join(" · ");
  // Название операции уже стоит рядом — в тексте его не повторяем.
  return text.replace(/^(Инвентаризация|Исправление прихода|Возврат поставщику)[:\s]*/, "");
}

// Приход — зелёным, расход — красным: цифру со знаком глазами не ищут.
const TONE = {
  SUPPLY: "ok",
  SALE: "red",
  RETURN: "blue",
  WRITE_OFF: "amber",
  ADJUSTMENT: "",
  // Исправление прихода — запись «было → стало» без движения (D-70).
  CORRECTION: "blue",
};

export function MoveType({ row }) {
  const { t } = useTranslation();
  return row.supplier_return
    ? <span className="badge amber">{t("journal.supplierReturn")}</span>
    : <span className={`badge ${TONE[row.type] || ""}`}>{t(`logType.${row.type}`, row.type_display)}</span>;
}

/** Сколько ушло или пришло. У рулона — МЕТРЫ: отрезали 5 пог.м, а склад считает
 *  площадь. Метры записаны в самой операции: партии бывают разной ширины. */
export function MoveAmount({ row }) {
  const { t } = useTranslation();
  const metres = row.metres_changed == null ? null : Number(row.metres_changed);
  const value = metres ?? row.sheets_changed ?? Number(row.quantity_changed);
  const unit = metres != null ? t("unit.METER") : row.sheets_changed != null ? t("warehouse.sheetsShort") : t(`unit.${row.material_unit}`);
  // Исправление прихода движения не несёт: «было → стало» — в причине.
  if (!value) return <span className="muted">—</span>;
  return (
    <strong style={{ color: value < 0 ? "var(--danger-ink)" : "var(--ok-ink)", whiteSpace: "nowrap" }}>
      {value > 0 ? "+" : "−"}{formatNumber(Math.abs(value), { max: 2 })} {unit}
    </strong>
  );
}

// `materialId` — открыли «Всю историю» из карточки материала.
export default function StockJournal({ materialId = "" }) {
  const { t } = useTranslation();
  const { seesMoney } = useAuth();
  const { toast } = useUI();
  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(0);
  const [page, setPage] = useState(1);
  const [type, setType] = useState("");
  const [material, setMaterial] = useState(materialId);
  const [period, setPeriod] = useState({ year: new Date().getFullYear(), month: null });
  const [materials, setMaterials] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get("/warehouse/materials/", { params: { ordering: "name", page_size: 500 } })
      .then((r) => setMaterials(r.data.results));
  }, []);

  useEffect(() => {
    setLoading(true);
    const params = { page };
    if (type) params.type = type;
    if (material) params.material = material;
    // Год без месяца не фильтрует ничего: «все месяцы» — это вся история.
    if (period.month) {
      params.year = period.year;
      params.month = period.month;
    }
    api
      .get("/warehouse/inventory-logs/", { params })
      .then((r) => {
        setRows(r.data.results);
        setCount(r.data.count);
      })
      // Не загрузилось — это не «движений нет».
      .catch((e) => toast(apiError(e, t("common.loadFailed")), "error"))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, type, material, period]);

  // Смена фильтра возвращает на первую страницу — иначе «страница 4» уводит в
  // пустоту, когда после фильтра осталось десять строк.
  const filter = (setter) => (value) => {
    setter(value);
    setPage(1);
  };

  const pageSize = 25;
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const fmtDate = (iso) => formatDate(iso);

  const columns = [
    {
      key: "happened_at",
      label: t("journal.date"),
      render: (r) => fmtDate(r.happened_at),
    },
    { key: "type", label: t("journal.type"), render: (r) => <MoveType row={r} /> },
    { key: "material_name", label: t("checkout.material") },
    { key: "quantity_changed", label: t("journal.change"), render: (r) => <MoveAmount row={r} /> },
    {
      key: "reason",
      label: t("stock4.where"),
      render: (r) => <span className="muted journal-reason" title={r.reason || ""}>{moveText(r, t) || "—"}</span>,
    },
    // Стоимость движения — только тем, кто видит деньги.
    ...(seesMoney ? [{
      key: "cost",
      label: t("journal.cost"),
      render: (r) => (r.cost != null && Number(r.quantity_changed) ? formatMoney(r.cost, { fraction: 2 }) : "—"),
    }] : []),
    {
      key: "created_by_username",
      label: t("journal.who"),
      render: (r) => r.created_by_username || "—",
    },
  ];

  return (
    <>
      {/* Подписи у всех трёх фильтров: у выбора месяца она есть по своей
          природе, и без подписей у соседей ряд выглядел как случайный набор
          выпадашек разной высоты. */}
      <div className="toolbar" style={{ alignItems: "flex-end" }}>
        <Field style={{ margin: 0 }} label={t("journal.type")}>
          <select value={type} onChange={(e) => filter(setType)(e.target.value)}>
            <option value="">{t("journal.allTypes")}</option>
            {TYPES.map((code) => (
              <option key={code} value={code}>{t(`logType.${code}`)}</option>
            ))}
          </select>
        </Field>
        <Field style={{ margin: 0 }} label={t("checkout.material")}>
          <select value={material} onChange={(e) => filter(setMaterial)(e.target.value)}>
            <option value="">{t("journal.allMaterials")}</option>
            {materials.map((m) => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
        </Field>
        <MonthPicker value={period} onChange={filter(setPeriod)} />
        {/* Выгрузка журнала в Excel — с теми же фильтрами (XL-06). */}
        <button
          type="button"
          className="secondary"
          onClick={() => downloadFile("/warehouse/inventory-logs/", {
            export: "csv",
            ...(type ? { type } : {}),
            ...(material ? { material } : {}),
            ...(period.month ? { year: period.year, month: period.month } : {}),
          }, "zhurnal-sklada.csv")}
        >
          {t("stock2.toExcel")}
        </button>
      </div>

      <DataTable columns={columns} rows={rows} empty={loading ? t("common.loading") : t("journal.empty")} />

      {pages > 1 && (
        <div className="toolbar" style={{ marginTop: 14, alignItems: "center" }}>
          <button className="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            ‹ {t("common.back")}
          </button>
          <span className="muted" style={{ alignSelf: "center" }}>
            {t("journal.pageOf", { page, pages, count })}
          </span>
          <button className="ghost" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            {t("common.next")} ›
          </button>
        </div>
      )}
    </>
  );
}
