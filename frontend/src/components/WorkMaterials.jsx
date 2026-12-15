import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import { useAuth } from "../auth/AuthContext.jsx";
import { formatDate, formatMoney, formatNumber } from "../utils/format.js";
import DataTable from "./DataTable.jsx";
import Field from "./Field.jsx";
import Hint from "./Hint.jsx";
import { MachineTable, ServiceMargin } from "./WorkReports.jsx";

const ru = (iso) => formatDate(iso);
const som = (n) => formatMoney(n);
const q2 = (n) => formatNumber(n, { max: 2 });

function Stat({ label, value, color, sub, hint }) {
  return (
    <div className="stat">
      <div className="label">{label}{hint ? <Hint text={hint} /> : null}</div>
      <div className="value" style={color ? { color: `var(--${color}-ink)` } : undefined}>
        {value}
      </div>
      {/* Вторая строка — объём работы под суммой: 12 000 сом это много мелких
          резов или один большой лист, по одной сумме не видно. */}
      {sub ? <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>{sub}</div> : null}
    </div>
  );
}

// Работа цеха за период: материал и склад, станки, кто сколько отрезал, продажи
// и резка по материалам. Раньше всё это стояло в «Финансах»; там теперь только
// деньги (Финансы v3, Ф-6). Цифры те же: `/finance/report/` и
// `/finance/material-report/` за период «Обзора».
export default function WorkMaterials({ report, matReport, matTotals }) {
  const { t } = useTranslation();
  const { isAccountant: readOnly } = useAuth();
  const [matFilter, setMatFilter] = useState("");

  const filteredMat = matFilter
    ? matReport.filter((r) => String(r.id) === matFilter)
    : matReport;

  function downloadCsv() {
    const head = [
      t("common.name"), t("warehouse.type"), t("finance.colOrders"),
      t("finance.colSoldArea"), t("finance.colSoldSheets"),
      t("finance.colMatSum"), t("finance.colCutSum"), t("finance.colReceived"),
      t("finance.colStock"),
    ];
    const lines = [head.join(";")];
    for (const r of filteredMat) {
      lines.push([
        r.name,
        r.type || "",
        r.orders,
        Number(r.sold_area || 0).toFixed(2),
        Number(r.sold_sheets || 0).toFixed(2),
        Math.round(Number(r.material_revenue || 0)),
        Math.round(Number(r.cut_revenue || 0)),
        Number(r.received || 0).toFixed(2),
        Number(r.stock || 0).toFixed(2),
      ].join(";"));
    }
    if (matTotals && !matFilter) {
      lines.push([
        t("finance.totalRow"), "", matTotals.orders,
        Number(matTotals.sold_area || 0).toFixed(2),
        Number(matTotals.sold_sheets || 0).toFixed(2),
        Math.round(Number(matTotals.material_revenue || 0)),
        Math.round(Number(matTotals.cut_revenue || 0)),
        Number(matTotals.received || 0).toFixed(2),
        "",
      ].join(";"));
    }
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "rezka-po-materialam.csv";
    a.click();
  }

  // Складской лист «как в Excel» живёт на Складе, отдельной вкладкой. Здесь —
  // прежняя таблица продаж и резки по материалам.
  const matColumns = [
    { key: "name", label: t("common.name"), render: (r) => <strong>{r.name}</strong> },
    { key: "type", label: t("warehouse.type"), render: (r) => (r.type ? <span className="chip">{r.type}</span> : "—") },
    { key: "orders", label: t("finance.colOrders") },
    { key: "sold_area", label: t("finance.colSoldArea"), render: (r) => q2(r.sold_area) },
    { key: "sold_sheets", label: t("finance.colSoldSheets"), render: (r) => q2(r.sold_sheets) },
    { key: "material_revenue", label: t("finance.colMatSum"), render: (r) => som(r.material_revenue) },
    { key: "cut_revenue", label: t("finance.colCutSum"), render: (r) => som(r.cut_revenue) },
    { key: "received", label: t("finance.colReceived"), render: (r) => q2(r.received) },
    {
      key: "stock",
      label: t("finance.colStock"),
      // У строки «Материал клиента» (резка своего материала) склада нет вовсе —
      // ни остатка, ни единицы. Прочерк честнее, чем «0 unit.».
      render: (r) => (r.unit ? `${q2(r.stock)} ${t(`unit.${r.unit}`)}` : "—"),
    },
  ];

  if (!report) return null;
  const blockHead = (label) => <h3 style={{ marginTop: 0 }}>{label}</h3>;

  return (
    <>
      {report.materials && (
        <div className="card" style={{ marginTop: 16 }}>
          {blockHead(t("finance.blockMaterials"))}
          <div className="mat-grid">
            <div>
              <div className="mat-sub">{t("finance.matMarginTitle")}</div>
              <div className="crow">
                <span className="k">{t("finance.revenueAll")}</span>
                <span>{som(report.revenue)}</span>
              </div>
              {/* Расход материала в прибыли — СЕБЕСТОИМОСТЬ ПРОДАННОГО (решение
                  заказчика, 2026-08-24), а не закуп: деньги, переложенные в
                  склад, месяц убыточным не делают. */}
              <div className="crow">
                <span className="k">
                  {t("finance.cogs")}
                  <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>{t("finance.cogsRowHint")}</div>
                </span>
                <span style={{ color: "var(--danger-ink)" }}>− {som(report.cogs)}</span>
              </div>
              {/* Потери материала (брак, недостача) — в себестоимости, до
                  валовой прибыли (D-15): маржа материала без них врала бы. */}
              {Number(report.losses?.cost || 0) > 0 && (
                <div className="crow">
                  <span className="k">
                    {t("ladder.losses")}
                    <Hint text={t("terms.losses")} />
                  </span>
                  <span style={{ color: "var(--danger-ink)" }}>− {som(report.losses.cost)}</span>
                </div>
              )}
              {Number(report.losses?.cost || 0) < 0 && (
                <div className="crow">
                  <span className="k">
                    {t("ladder.surplus")}
                    <Hint text={t("terms.surplus")} />
                  </span>
                  <span>+ {som(-report.losses.cost)}</span>
                </div>
              )}
              <div className="crow mat-result">
                <strong>{t("finance.grossProfit")}</strong>
                <strong style={{ color: Number(report.gross_margin) >= 0 ? "var(--ok-ink)" : "var(--danger-ink)" }}>
                  {som(report.gross_margin)}
                </strong>
              </div>
              {/* Обрезки — часть этой же себестоимости, которая до клиента не
                  дошла: «сколько я подарил». Только когда ширину изделия
                  называли, иначе «0» означал бы «отхода нет». */}
              {Number(report.offcuts?.area) > 0 && (
                <div className="crow">
                  <span className="k">{t("finance.offcuts")}</span>
                  <span>
                    {q2(report.offcuts.area)} {t("finance.sqmShort")}{" "}
                    <span className="muted">· {som(report.offcuts.cost)}</span>
                  </span>
                </div>
              )}
              {/* Правила прайса за период (D-62): уже внутри выручки — это
                  раскладка «откуда разница с каталогом», не отдельные деньги. */}
              {["urgency", "minimum", "discount"].some((k) => Number(report.pricing_rules?.[k]?.amount) > 0) && (
                <div className="pricing-rules-block">
                  <div className="mat-sub">
                    {t("finance.rulesTitle")}
                    <Hint text={t("finance.rulesHint")} />
                  </div>
                  {["urgency", "minimum", "discount"].map((k) =>
                    Number(report.pricing_rules[k].amount) > 0 ? (
                      <div className="crow" key={k}>
                        <span className="k">
                          {t(`finance.rules_${k}`)}
                          <span className="muted" style={{ fontSize: 12 }}>
                            {" "}· {t("finance.rulesOrders", { n: report.pricing_rules[k].orders })}
                          </span>
                        </span>
                        <span style={k === "discount" ? { color: "var(--danger-ink)" } : undefined}>
                          {k === "discount" ? "− " : "+ "}
                          {som(report.pricing_rules[k].amount)}
                        </span>
                      </div>
                    ) : null
                  )}
                </div>
              )}
            </div>
            {report.stock?.reconcile && (
              <div>
                {/* ЦЕПОЧКА склада: было → пришло → продали → лежит. Брак и
                    недостача строкой не стоят (просьба владельца 27.09) — это
                    расход, он в ОПиУ; разницу объясняем словами ниже. */}
                <div className="mat-sub">{t("finance.matStockTitle")}</div>
                <div className="crow">
                  <span className="k">{t("finance.stockOpening")}</span>
                  <span>{som(report.stock.reconcile.opening)}</span>
                </div>
                {/* Накладная «Начальные остатки» внутри периода — не закуп,
                    но на склад легла: без строки цепочка не сходилась. */}
                {Number(report.stock.reconcile.opening_in_period || 0) !== 0 && (
                  <div className="crow">
                    <span className="k">{t("finance.stockOpeningInPeriod")}</span>
                    <span>+ {som(report.stock.reconcile.opening_in_period)}</span>
                  </div>
                )}
                <div className="crow">
                  <span className="k">{t("finance.stockPurchases")}</span>
                  <span>+ {som(report.stock.reconcile.purchases)}</span>
                </div>
                <div className="crow">
                  <span className="k">{t("finance.stockSoldAtCost")}</span>
                  <span style={{ color: "var(--danger-ink)" }}>− {som(report.stock.reconcile.cogs)}</span>
                </div>
                <div className="crow mat-result">
                  <strong>
                    {report.stock.as_of
                      ? t("finance.stockValueOn", { date: ru(report.stock.as_of) })
                      : t("finance.stockValueNow")}
                  </strong>
                  <strong>{som(report.stock.reconcile.value_now)}</strong>
                </div>
                <p className="muted" style={{ fontSize: 12, margin: "6px 0 0" }}>
                  {t("finance.stockDiffHint")}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <h3>{t("finance.cuttingTitle")}</h3>
        {/* Блок читался непонятно: три цифры подряд без единого слова о том,
            что они значат. Объяснение стоит прямо здесь, а не в документации —
            искать его никто не пойдёт. */}
        <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>{t("finance.cuttingHint")}</p>
        <div className="stat-grid">
          {/* ГЛАВНАЯ величина — квадратные метры, а не сумма: вопрос «сколько
              наработал станок» это про объём работы, а деньги с него —
              следствие ставки. Сумма и погонные метры ушли под цифру. */}
          <Stat
            label={t("finance.cuttingTotal")}
            value={`${q2(report.cutting?.area)} ${t("finance.sqmShort")}`}
            sub={t("finance.cuttingVolumeArea", {
              pm: q2(report.cutting?.running_meters),
              sum: som(report.cutting?.total),
            })}
          />
          {/* Разбивка по СТАНКАМ: показываем только те, на которых в периоде
              реально резали, — пустые карточки ничего не сообщают. */}
          {(report.cutting?.rows || []).map((row) => (
            <Stat
              key={row.id ?? "none"}
              label={row.name}
              value={`${q2(row.area)} ${t("finance.sqmShort")}`}
              sub={t("finance.cuttingVolumeArea", {
                pm: q2(row.running_meters),
                sum: som(row.amount),
              })}
            />
          ))}
        </div>

        {/* Станки целиком: резка и прочие работы, возвраты колонкой, ряд по дням. */}
        <MachineTable cutting={report.cutting} />

        {/* Расчётная ЗП мастера — доля от стоимости работы резки по ставке из
            «Цен и услуг». Настройка была, а цифры нигде не было. Справочно: в
            прибыль не входит, зарплаты вносятся записями. */}
        {Number(report.cutting?.master_commission_percent) > 0 && (
          <p className="muted" style={{ fontSize: 13, margin: "10px 0 0" }}>
            {t("finance.masterShare", {
              pct: q2(report.cutting.master_commission_percent),
              sum: som(report.cutting.master_share),
            })}{" "}
            <span style={{ fontSize: 12 }}>{t("finance.masterShareHint")}</span>{" "}
            <Link to={readOnly ? "/acc/payroll" : "/admin/payroll"} className="btn-link" style={{ padding: "2px 10px", marginLeft: 4 }}>
              {t("finance.toPayroll")}
            </Link>
          </p>
        )}

        {/* Кто сколько отрезал: по исполнителю строки резки (волна 2), у строк
            без исполнителя — по тому, кто оформил заказ. Так и подписано. */}
        {(report.cutting?.by_user || []).length > 0 && (
          <>
            <h4 style={{ margin: "18px 0 2px" }}>{t("finance.cuttingByUser")}</h4>
            <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
              {t("finance.cuttingByUserHint")}
            </p>
            <div className="stat-grid">
              {report.cutting.by_user.map((u) => (
                <Stat
                  key={u.id ?? "none"}
                  label={u.name}
                  value={`${q2(u.area)} ${t("finance.sqmShort")}`}
                  sub={
                    Number(report.cutting?.master_commission_percent) > 0
                      ? t("finance.cuttingUserShare", {
                          pm: q2(u.running_meters),
                          sum: som(u.amount),
                          share: som(u.master_share),
                        })
                      : t("finance.cuttingUserPm", { pm: q2(u.running_meters) })
                  }
                />
              ))}
            </div>
          </>
        )}

        {/* Выручка и маржа по видам услуг (PNL-06). */}
        <ServiceMargin services={report.services} />
      </div>

      <details className="card" style={{ marginTop: 16 }}>
        <summary style={{ cursor: "pointer", fontWeight: 600, color: "var(--accent-ink)" }}>
          {t("finance.materialReportTitle")}
        </summary>
        <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-end", marginTop: 12, gap: 10, flexWrap: "wrap" }}>
          <Field style={{ margin: 0, minWidth: 220 }} label={t("finance.filterMaterial")}>
            <select value={matFilter} onChange={(e) => setMatFilter(e.target.value)}>
              <option value="">{t("common.all")}</option>
              {matReport.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
          </Field>
          <button className="secondary" onClick={downloadCsv} disabled={!filteredMat.length}>
            {t("finance.downloadCsv")}
          </button>
        </div>
        <div style={{ marginTop: 12, overflowX: "auto" }}>
          <DataTable columns={matColumns} rows={filteredMat} />
          {/* ИТОГО по всем материалам. При фильтре по одному материалу не
              показываем — там итог совпал бы с единственной строкой. */}
          {matTotals && !matFilter && (
            <div
              className="crow"
              style={{
                background: "var(--primary-soft)",
                borderRadius: "var(--r-md)",
                padding: "10px 14px",
                marginTop: 8,
                flexWrap: "wrap",
                gap: 12,
              }}
            >
              <strong style={{ color: "var(--accent-ink)" }}>{t("finance.totalRow")}</strong>
              <span>
                <span className="muted">{t("finance.colOrders")}:</span> <strong>{matTotals.orders}</strong>
                {" · "}
                <span className="muted">{t("finance.colSoldArea")}:</span> <strong>{q2(matTotals.sold_area)}</strong>
                {" · "}
                <span className="muted">{t("finance.colMatSum")}:</span> <strong>{som(matTotals.material_revenue)}</strong>
                {" · "}
                <span className="muted">{t("finance.colCutSum")}:</span>{" "}
                <strong style={{ color: "var(--accent-ink)" }}>{som(matTotals.cut_revenue)}</strong>
                {" · "}
                <span className="muted">{t("finance.colReceived")}:</span> <strong>{q2(matTotals.received)}</strong>
              </span>
            </div>
          )}
        </div>
      </details>
    </>
  );
}
