import { useTranslation } from "react-i18next";

import i18n from "../../i18n/index.js";
import { formatMoneyExact, formatNumber } from "../../utils/format.js";

// Целые — без дробей, с тыйынами — до тыйына: сумма строк должна сходиться с
// итогом на глаз, округление до сома этого не даёт.
export const num = (n) => formatNumber(n, { max: Math.round(Number(n || 0) * 100) % 100 ? 2 : 0 });
export const som = (n) => formatMoneyExact(n);
export const signed = (n) => `${Number(n) > 0 ? "+" : ""}${num(n)}`;
export const today = () => new Date().toLocaleDateString("sv-SE");

const pad = (n) => String(n).padStart(2, "0");
const lastDay = (y, m) => new Date(y, m, 0).getDate();

/** Границы выбранного периода. Код: «2026-12», «2026-q4», «2026». */
export function periodRange(code) {
  const [y, part] = String(code).split("-");
  const year = Number(y);
  if (!part) return { date_from: `${year}-01-01`, date_to: `${year}-12-31` };
  if (part[0] === "q") {
    const end = Number(part[1]) * 3;
    return { date_from: `${year}-${pad(end - 2)}-01`, date_to: `${year}-${pad(end)}-${lastDay(year, end)}` };
  }
  return { date_from: `${year}-${part}-01`, date_to: `${year}-${part}-${pad(lastDay(year, Number(part)))}` };
}

export const monthCode = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

export function periodLabel(code) {
  const t = i18n.t.bind(i18n);
  const [y, part] = String(code).split("-");
  if (!part) return t("fin3.yearN", { year: y });
  if (part[0] === "q") return t("fin3.quarterN", { n: part[1], year: y });
  const names = t("months", { returnObjects: true });
  return `${Array.isArray(names) ? names[Number(part) - 1] : part} ${y}`;
}

/** Один период на весь раздел: месяц, квартал или год. */
export function PeriodSelect({ value, onChange }) {
  const { t } = useTranslation();
  const now = new Date();
  const months = Array.from({ length: 24 }, (_, i) => monthCode(new Date(now.getFullYear(), now.getMonth() - i, 1)));
  const quarters = [];
  for (let i = 0, q = Math.floor(now.getMonth() / 3) + 1, y = now.getFullYear(); i < 8; i += 1) {
    quarters.push(`${y}-q${q}`);
    q -= 1;
    if (!q) { q = 4; y -= 1; }
  }
  const years = [0, 1, 2, 3].map((i) => String(now.getFullYear() - i));
  const known = [...months, ...quarters, ...years].includes(value);
  const option = (code) => <option key={code} value={code}>{periodLabel(code)}</option>;
  return (
    <label className="fin-period">
      <span>{t("fin3.period")}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {!known && option(value)}
        <optgroup label={t("fin3.months")}>{months.map(option)}</optgroup>
        <optgroup label={t("fin3.quarters")}>{quarters.map(option)}</optgroup>
        <optgroup label={t("fin3.years")}>{years.map(option)}</optgroup>
      </select>
    </label>
  );
}

/** Название строки отчёта: перевод по ключу, а свои виды расхода — как назвал цех. */
const rowKey = (report, key) => `fin3.row.${report === "cash-flow" ? "cash" : report === "balance" ? "bal" : "pnl"}_${String(key || "").replace(/[:.]/g, "_")}`;
export function rowLabel(t, report, row) {
  return t(rowKey(report, row.key), { defaultValue: row.label });
}

/** То же для детализации: строка «октябрь» или название материала ведёт в ту же
 *  строку отчёта, но называется по-своему — переводим только точное совпадение. */
export function drillLabel(t, report, line, label) {
  const key = rowKey(report, line);
  return i18n.getResource("ru", "translation", key) === label ? t(key) : label;
}

/** Цифра, под которой можно посмотреть операции. */
export function Amount({ value, onClick, label, plain, sign }) {
  const text = sign ? signed(value) : num(value);
  if (!onClick || plain) return <span>{text}</span>;
  return (
    <button type="button" className="amt" onClick={onClick} aria-label={label ? `${label}: ${text}` : undefined}>
      {text}
    </button>
  );
}

export function Segmented({ label, value, onChange, options }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.key} type="button" aria-pressed={value === o.key} className={value === o.key ? "on" : ""}
          onClick={() => onChange(o.key)}>
          {o.label}{o.sub ? <small>{o.sub}</small> : null}
        </button>
      ))}
    </div>
  );
}
