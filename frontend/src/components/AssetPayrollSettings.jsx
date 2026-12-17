import { useTranslation } from "react-i18next";

import api from "../api/api.js";
import { apiError } from "../api/errors.js";
import { useUI } from "./UIProvider.jsx";
import { formatMoney } from "../utils/format.js";

const som = (n) => formatMoney(n);
// Настройки амортизации и расчёта зарплаты (2026-10-07):
//   · порог капвложения — покупка в «Инвестициях» от этой суммы становится
//     активом с амортизацией, дешевле — сразу расходом (D-22, 20 000 сом);
//   · «аренда до» — улучшение арендованного цеха амортизируется не дольше
//     аренды (D-13).
// Ставка налога — отдельно, `finance/TaxSettings.jsx`.
// У уже внесённых покупок решение и срок записаны в них самих — правка порога
// или аренды прошлое не трогает.
export default function AssetPayrollSettings({ settings, readOnly, onSettings, onChanged }) {
  const { t } = useTranslation();
  const { toast } = useUI();

  function save(field, value) {
    api.patch("/finance/settings/", { [field]: value })
      .then((r) => {
        onSettings?.(r.data);
        onChanged?.();
      })
      .catch((e) => toast(apiError(e, t("common.error")), "error"));
  }

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3>{t("assetTax.title")}</h3>
      <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>{t("assetTax.hint")}</p>

      <div className="crow">
        <span className="k">
          {t("assetTax.threshold")}
          <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>{t("assetTax.thresholdHint")}</div>
        </span>
        {readOnly ? (
          <strong>{som(settings.capitalization_threshold)}</strong>
        ) : (
          <input
            type="number"
            min="0"
            value={settings.capitalization_threshold ?? ""}
            onChange={(e) => onSettings?.({ ...settings, capitalization_threshold: e.target.value })}
            onBlur={(e) => save("capitalization_threshold", e.target.value === "" ? 0 : e.target.value)}
            style={{ width: 150, height: 34, textAlign: "right" }}
          />
        )}
      </div>

      <div className="crow">
        <span className="k">
          {t("assetTax.leaseUntil")}
          <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>{t("assetTax.leaseUntilHint")}</div>
        </span>
        {readOnly ? (
          <strong>{settings.lease_until || t("assetTax.notSet")}</strong>
        ) : (
          <input
            type="date"
            value={settings.lease_until || ""}
            onChange={(e) => save("lease_until", e.target.value || null)}
            style={{ width: 170, height: 34 }}
          />
        )}
      </div>

      <h4 style={{ margin: "18px 0 2px" }}>{t("payrollSettings.title")}</h4>
      <div className="crow">
        <span className="k">
          {t("payrollSettings.prevDay")}
          <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>{t("payrollSettings.prevDayHint")}</div>
        </span>
        {readOnly ? (
          <strong>{settings.payroll_prev_month_until_day ?? 31}</strong>
        ) : (
          <input
            type="number" min="0" max="31"
            value={settings.payroll_prev_month_until_day ?? ""}
            onChange={(e) => onSettings?.({ ...settings, payroll_prev_month_until_day: e.target.value })}
            onBlur={(e) => save("payroll_prev_month_until_day", e.target.value === "" ? 0 : Number(e.target.value))}
            style={{ width: 90, height: 34, textAlign: "right" }}
          />
        )}
      </div>
      <div className="crow">
        <span className="k">
          {t("payrollSettings.shareInMargin")}
          <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>{t("payrollSettings.shareInMarginHint")}</div>
        </span>
        {readOnly ? (
          <strong>{settings.master_share_in_margin ? t("payrollSettings.yes") : t("payrollSettings.no")}</strong>
        ) : (
          <input
            type="checkbox" style={{ width: 22, height: 22, minHeight: 0 }}
            checked={!!settings.master_share_in_margin}
            onChange={(e) => save("master_share_in_margin", e.target.checked)}
            aria-label={t("payrollSettings.shareInMargin")}
          />
        )}
      </div>
    </div>
  );
}
