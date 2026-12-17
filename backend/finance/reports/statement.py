"""Три формы за ОДИН период и «Главное» (Финансы v3, Ф-1, Ф-6).

Год таблицей (12 месяцев, кварталы) остаётся в `pnl_year`, `cash_flow_year`,
`bridge_year`. Здесь — то, что человек открывает каждый день: две колонки
«строка — сумма», где каждая цифра кликается (`reports.drill`).
"""
from __future__ import annotations

from datetime import timedelta

from django.utils import timezone

from .. import chart
from ..models import ExpenseKind
from ..opening_cash import opening_info
from ..periods import month_end, month_start
from .balance import available_profit, balance
from .bridge import bridge
from .cashflow import cash_flow
from .money import ZERO, total
from .pnl import pnl
from .scope import report_scope


def _row(key, label, amount, *, kind="row", level=1, info=False, always=False):
    return {"key": key, "label": label, "amount": amount, "kind": kind, "level": level,
            # Строка-пояснение: в сумму не входит («в т. ч. карго»).
            "info": info, "always": always, "zero": not amount}


def pnl_rows(p) -> list[dict]:
    from .drill import cargo_in_cogs

    L = chart.PNL_LINES
    d_from, d_to = p["period"]["from"], p["period"]["to"]
    rows = [
        _row("revenue", "Выручка", p["revenue"], kind="total", level=0, always=True),
        _row("revenue_material", "Материал", p["revenue_material"]),
        _row("revenue_cutting", "Резка (ЧПУ и лазер)", p["revenue_cutting"]),
        _row("revenue_other", "Прочие работы и услуги", p["revenue_other"]),
        _row("cogs", "Себестоимость проданного (по партиям)", -p["cogs_total"], kind="subtotal", level=0, always=True),
        _row("cogs_material", L[chart.COGS_MATERIAL], -p["cogs_material"]),
        _row("cogs_services", L[chart.COGS_SERVICES], -p["cogs_services"]),
        _row("cogs_warranty", L[chart.COGS_WARRANTY], -p["cogs_warranty"]),
        _row("cogs_cargo", L[chart.COGS_CARGO], -p["cogs_cargo"]),
        _row("losses", L[chart.LOSSES], -p["losses"]),
        _row("cargo_in_cogs", "в т. ч. карго в себестоимости", -total(r["amount"] for r in cargo_in_cogs(d_from, d_to)), info=True),
        _row("gross", "Валовая прибыль", p["gross_profit"], kind="total", level=0, always=True),
        _row("opex", "Расходы цеха", -p["opex"]["total"], kind="subtotal", level=0, always=True),
    ]
    # Расходы цеха — разделами: материалы, постоянные, переменные (D-259).
    for block in p["opex"]["blocks"]:
        rows.append(_row(f"opex:{block['block']}", block["label"], -block["total"], kind="group"))
        for r in block["rows"]:
            rows.append(_row(f"kind:{r['kind_id']}", r["name"], -r["amount"], level=2))
    rows += [
        _row("opex_cash_manual", L[chart.OPEX_CASH_MANUAL], -p["opex_cash_manual"], level=0),
        _row("cash_count", L[chart.CASH_COUNT], p["cash_count"], level=0),
        _row("depreciation", "Амортизация", -p["depreciation"], level=0),
        _row("disposal", L[chart.DISPOSAL], -p["disposal"], level=0),
        _row("operating", "Операционная прибыль", p["operating_profit"], kind="total", level=0, always=True),
        _row("dividends_in", L[chart.DIVIDENDS_IN], p["dividends_in"], level=0),
        _row("interest", L[chart.INTEREST], -p["interest"], level=0),
        _row("tax", p["tax_label"], -p["tax"], level=0),
        _row("net", "Чистая прибыль", p["net_profit"], kind="grand", level=0, always=True),
    ]
    return rows


# Строки ОДДС, которые в ОПиУ стоят «Расходами цеха»: статьи одни и те же, а
# суммы — оплаченное в периоде против начисленного за него.
PAYROLL_LINES = ("payroll", "expense_manual", "salary_manual")


def expense_lines(cf, p) -> tuple[list, list]:
    """Операционные строки ОДДС → (прочие, расходы цеха по статьям ОПиУ).

    Статьи берутся из ОПиУ (D-247): у каждой рядом — сколько начислено. Статья,
    которую в периоде начислили, но не оплатили, стоит с нулём денег."""
    accrued = {r["kind_id"]: r["amount"] for block in p["opex"]["blocks"] for r in block["rows"]}
    names = {r["kind_id"]: r["name"] for block in p["opex"]["blocks"] for r in block["rows"]}
    plain, shop = [], []
    for ln in cf["sections"][chart.OPERATING]["lines"]:
        (shop if ln["key"].startswith("kind:") or ln["key"] in PAYROLL_LINES else plain).append(dict(ln))
    by_key = {ln["key"]: ln for ln in shop}
    if "payroll" in by_key:
        # Зарплата по ведомости начислена статьёй «Зарплата», выплачена — своей строкой.
        salary = ExpenseKind.objects.filter(code=ExpenseKind.SALARY).values_list("id", flat=True).first()
        by_key["payroll"]["accrued"] = accrued.pop(salary, ZERO)
    for key in ("expense_manual", "salary_manual"):
        if key in by_key:
            by_key[key]["accrued"] = -by_key[key]["amount"]
    for kind_id, amount in accrued.items():
        line = by_key.get(f"kind:{kind_id}")
        if line is None:
            shop.append({"key": f"kind:{kind_id}", "label": names[kind_id], "amount": ZERO, "accrued": amount})
        else:
            line["accrued"] = amount
    return plain, shop


def cash_rows(cf, p) -> list[dict]:
    """ОДДС: остаток на начало → три вида деятельности → чистый поток → остаток на конец."""
    rows = [_row("opening", "Остаток на начало периода", cf["opening"], kind="balance", level=0, always=True)]
    for section in chart.FLOW_SECTIONS:
        data = cf["sections"][section]
        rows.append(_row(f"section:{section}", chart.CASH_SECTIONS[section], chart.shown(section, data["total"]),
                         kind="subtotal", level=0, always=True))
        if section != chart.OPERATING:
            rows += [_row(f"{section}:{ln['key']}", ln["label"], chart.shown(section, ln["amount"]))
                     for ln in data["lines"]]
            continue
        plain, shop = expense_lines(cf, p)
        rows += [_row(f"{section}:{ln['key']}", ln["label"], ln["amount"]) for ln in plain if ln["order"] < 40]
        if shop:
            rows.append({
                **_row("operating:expenses", "Расходы цеха (статьи из ОПиУ)", total(ln["amount"] for ln in shop),
                       kind="group", always=True),
                "pnl": -p["opex"]["total"] - p["opex_cash_manual"],
            })
            rows += [
                {**_row(f"{section}:{ln['key']}", ln["label"], ln["amount"], level=2,
                        always=bool(ln.get("accrued"))), "pnl": -ln.get("accrued", ZERO)}
                for ln in shop
            ]
        rows += [_row(f"{section}:{ln['key']}", ln["label"], ln["amount"]) for ln in plain if ln["order"] >= 40]
    rows.append(_row("net", "Чистый денежный поток", cf["net_flow"], kind="total", level=0, always=True))
    outside = cf["sections"][chart.OUTSIDE]
    if outside["lines"]:
        rows.append(_row("section:outside", chart.CASH_SECTIONS[chart.OUTSIDE], outside["total"],
                         kind="subtotal", level=0, always=True))
        rows += [_row(f"outside:{ln['key']}", ln["label"], ln["amount"]) for ln in outside["lines"]]
    rows.append(_row("closing", "Остаток на конец периода", cf["closing"], kind="grand", level=0, always=True))
    return rows


def balance_for_period(d_from, d_to) -> dict:
    """Баланс на конец периода и, рядом, на его начало: видно, во что
    превратились деньги — станок за 200 000 это «Деньги» минус 200 000 и
    «Оборудование» плюс 200 000."""
    day = min(d_to, timezone.localdate())
    now = balance(day)
    before = balance(min(d_from, day) - timedelta(days=1))
    for part in ("assets", "liabilities", "equity"):
        shown = {r["key"] for r in now[part]} | {r["key"] for r in before[part]}
        old = {r["key"]: r["amount"] for r in before["full"][part]}
        now[part] = [
            {**r, "start": old[r["key"]], "change": r["amount"] - old[r["key"]]}
            for r in now["full"][part] if r["key"] in shown
        ]
    for key in ("assets_total", "liabilities_total", "equity_total", "sources_total"):
        now[f"{key}_start"] = before[key]
    now["start_on"] = before["as_of"]
    del now["full"]
    return now


@report_scope
def statement(report, d_from, d_to) -> dict:
    out = {"report": report, "period": {"from": d_from, "to": d_to}}
    if report == "pnl":
        return {**out, "rows": pnl_rows(pnl(d_from, d_to))}
    if report == "cash-flow":
        cf = cash_flow(d_from, d_to)
        b = bridge(d_from, d_to)
        flow = {s: cf["sections"][s]["total"] for s in (*chart.FLOW_SECTIONS, chart.OUTSIDE)}
        return {
            **out, "rows": cash_rows(cf, pnl(d_from, d_to)),
            # Формула под таблицей. Вложенное — как на экране, плюсом, и вычитается.
            "formula": {**flow, "investing": chart.shown(chart.INVESTING, flow["investing"]),
                        "opening": cf["opening"], "net": cf["net_flow"], "closing": cf["closing"]},
            "opening_info": opening_info(d_from, d_to), "unmatched_transfers": cf["unmatched_transfers"],
            "bridge": {
                "net_profit": b["lines"][0]["amount"], "net_cash_flow": b["net_cash_flow"],
                "unexplained": b["unexplained"],
                "rows": [
                    _row(r["key"], r["label"], r["amount"], kind="total" if r["key"] == "net_profit" else "row",
                         always=r["key"] == "net_profit") for r in b["lines"]
                ],
            },
        }
    # Баланс — снимок на день: будущее ещё не наступило.
    return {**out, **balance_for_period(d_from, d_to)}


@report_scope
def home(d_from, d_to) -> dict:
    """«Главное»: пять цифр, куда ушли деньги, деньги за период."""
    from sales import reporting
    from sales.models import Receipt

    today = timezone.localdate()
    day = min(d_to, today)
    p, cf, b = pnl(d_from, d_to), cash_flow(d_from, d_to), balance(day)
    receipts = reporting._between(
        reporting.sold_receipts(Receipt.objects.all()), reporting.SOLD_ON, d_from, d_to).count()
    spent = sorted(
        (
            {"key": f"{section}:{ln['key']}", "label": ln["label"], "amount": -ln["amount"]}
            for section in chart.FLOW_SECTIONS for ln in cf["sections"][section]["lines"] if ln["amount"] < 0
        ),
        key=lambda r: -r["amount"],
    )
    labels = {r["key"]: r["amount"] for r in b["liabilities"]}
    return {
        "period": {"from": d_from, "to": d_to}, "as_of": day,
        "revenue": p["revenue"], "receipts": receipts,
        "net_profit": p["net_profit"], "gross_profit": p["gross_profit"], "tax": p["tax"],
        "cash": total(a["amount"] for a in b["cash_by_account"]), "cash_by_account": b["cash_by_account"],
        "owed_to_us": b["receivables"], "we_owe": b["owed_by_us"],
        "we_owe_suppliers": labels.get("payables", ZERO), "we_owe_accrued": labels.get("accrued", ZERO),
        "spent": spent, "spent_total": total(r["amount"] for r in spent),
        "cash_opening": cf["opening"], "cash_change": cf["net_flow"] + cf["outside"], "cash_closing": cf["closing"],
        "available": available_profit(day), "gap": b["gap"], "balanced": b["balanced"],
    }


def current_month():
    today = timezone.localdate()
    return month_start(today), month_end(today)


def day_before(day):
    return day - timedelta(days=1)
