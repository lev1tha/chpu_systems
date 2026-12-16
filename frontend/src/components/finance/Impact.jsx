import { useTranslation } from "react-i18next";

import { formatDate } from "../../utils/format.js";
import { monthCode, num, periodLabel } from "./common.jsx";

// Одна операция — три отчёта. Здесь, ещё до «Записать», видно, в какую строку
// каждой формы она ляжет и каким числом: те же правила, что на сервере
// (`finance/chart.py`). Запись [строка, знак]; строки названы как в отчётах.
const RULES = {
  EXPENSE: { pnl: ["pnl_opex", -1], cash: ["cash_section_operating", -1], bal: [["bal_cash", -1], ["bal_retained", -1]] },
  INTEREST: { pnl: ["pnl_interest", -1], cash: ["cash_section_operating", -1], bal: [["bal_cash", -1], ["bal_retained", -1]] },
  // Налог в прибыли уже начислен с выручки — уплата гасит обязательство.
  TAX: { cash: ["cash_section_operating", -1], bal: [["bal_cash", -1], ["bal_tax_payable", -1]] },
  // Деньги стали оборудованием: в ОДДС вложенное стоит плюсом (D-244).
  INVESTMENT: { wear: true, cash: ["cash_section_investing", 1], bal: [["bal_cash", -1], ["bal_equipment", 1]] },
  INVESTMENT_DEBT: { wear: true, bal: [["bal_equipment", 1], ["bal_equipment_debt", 1]] },
  INVESTMENT_OPENING: { wear: true, bal: [["bal_equipment", 1], ["bal_owner_in", 1]] },
  INSTALMENT: { cash: ["cash_section_investing", 1], bal: [["bal_cash", -1], ["bal_equipment_debt", -1]] },
  ADVANCE: { cash: ["cash_operating_client_advances", 1], bal: [["bal_cash", 1], ["bal_client_money", 1]] },
  DIVIDEND_IN: { pnl: ["pnl_dividends_in", 1], cash: ["cash_section_financing", 1], bal: [["bal_cash", 1], ["bal_retained", 1]] },
  LOAN_IN: { cash: ["cash_section_financing", 1], bal: [["bal_cash", 1], ["bal_loans", 1]] },
  LOAN_OUT: { cash: ["cash_section_financing", -1], bal: [["bal_cash", -1], ["bal_loans", -1]] },
  OWNER_IN: { cash: ["cash_section_financing", 1], bal: [["bal_cash", 1], ["bal_owner_in", 1]] },
  INVESTOR_IN: { cash: ["cash_section_financing", 1], bal: [["bal_cash", 1], ["bal_investors", 1]] },
  INVESTOR_OUT: { cash: ["cash_section_financing", -1], bal: [["bal_cash", -1], ["bal_investors", -1]] },
  DIVIDEND: { cash: ["cash_section_financing", -1], bal: [["bal_cash", -1], ["bal_retained", -1]] },
  WITHDRAWAL: { cash: ["cash_section_financing", -1], bal: [["bal_cash", -1], ["bal_withdrawals", -1]] },
};
const LIFE = 60;

const nextMonth = (date) => {
  const [y, m] = date.split("-").map(Number);
  return periodLabel(monthCode(new Date(y, m, 1)));
};

/** `rule` — ключ RULES; `month` — «за какой месяц» расход (пусто — месяц оплаты). */
export default function Impact({ rule, amount, date, month, life }) {
  const { t } = useTranslation();
  const spec = RULES[rule];
  const sum = Number(amount);
  if (!spec || !(sum > 0) || !date) return null;
  const value = (sign, n = sum) => `${sign > 0 ? "+" : "−"}${num(n)}`;
  const row = (key) => t(`fin3.row.${key}`);
  const line = (key, label, when, shown) => (
    <div key={key}><span>{label}{when && <small>{when}</small>}</span><strong>{shown}</strong></div>
  );
  const months = Number(life) > 0 ? Number(life) : LIFE;
  const forms = [
    ["formPnlSub", spec.pnl ? [line("p", row(spec.pnl[0]), periodLabel((month || date).slice(0, 7)), value(spec.pnl[1]))]
      : spec.wear ? [line("p", row("pnl_depreciation"), t("fin3.wearFrom", { month: nextMonth(date) }),
        t("fin3.perMonth", { sum: `−${num(Math.round((sum / months) * 100) / 100)}` }))] : null],
    ["formCashSub", spec.cash ? [line("c", row(spec.cash[0]), t("fin3.paidOn", { date: formatDate(date) }), value(spec.cash[1]))] : null],
    ["formBalance", spec.bal.map(([key, sign]) => line(key, row(key), null, value(sign)))],
  ];
  return (
    <section className="fin-impact" aria-label={t("fin3.landsIn")}>
      <h4>{t("fin3.landsIn")}</h4>
      <dl>
        {forms.map(([form, lines]) => (
          <div key={form} className="fin-impact-form">
            <dt>{t(`fin3.${form}`)}</dt>
            <dd>{lines || <span className="muted">{t("fin3.noImpact")}</span>}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
