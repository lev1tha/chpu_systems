"""Три формы за ОДИН период и «Главное» (Финансы v3, Ф-1, Ф-6).

Год таблицей (12 месяцев, кварталы) остаётся в `pnl_year`, `cash_flow_year`,
`bridge_year`. Здесь — то, что человек открывает каждый день: две колонки
«строка — сумма», где каждая цифра кликается (`reports.drill`).
"""
from __future__ import annotations

from datetime import timedelta

from django.utils import timezone

from .. import chart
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
    for block in p["opex"]["blocks"]:
        for r in block["rows"]:
            rows.append(_row(f"kind:{r['kind_id']}", r["name"], -r["amount"]))
    rows += [
        _row("opex_cash_manual", L[chart.OPEX_CASH_MANUAL], -p["opex_cash_manual"], level=0),
        _row("cash_count", L[chart.CASH_COUNT], p["cash_count"], level=0),
        _row("depreciation", "Амортизация", -p["depreciation"], level=0),
        _row("disposal", L[chart.DISPOSAL], -p["disposal"], level=0),
        _row("operating", "Операционная прибыль", p["operating_profit"], kind="total", level=0, always=True),
        _row("interest", L[chart.INTEREST], -p["interest"], level=0),
        _row("tax", p["tax_label"], -p["tax"], level=0),
        _row("net", "Чистая прибыль", p["net_profit"], kind="grand", level=0, always=True),
    ]
    return rows


SECTION_LABELS = {
    chart.OPERATING: "Работа цеха", chart.INVESTING: "Вложения в оборудование",
    chart.FINANCING: "Владелец, займы и участники", chart.OUTSIDE: "Переводы и ввод остатков",
}


def cash_rows(cf) -> list[dict]:
    rows = [_row("opening", "Было на начало", cf["opening"], kind="balance", level=0, always=True)]
    for section in (*chart.FLOW_SECTIONS, chart.OUTSIDE):
        data = cf["sections"][section]
        if not data["lines"] and section != chart.OPERATING:
            continue
        rows.append(_row(f"section:{section}", SECTION_LABELS[section], data["total"], kind="subtotal", level=0, always=True))
        rows += [_row(f"{section}:{ln['key']}", ln["label"], ln["amount"]) for ln in data["lines"]]
    rows.append(_row("net", "Изменение за период", cf["net_flow"] + cf["outside"], kind="total", level=0, always=True))
    rows.append(_row("closing", "Стало на конец", cf["closing"], kind="grand", level=0, always=True))
    return rows


@report_scope
def statement(report, d_from, d_to) -> dict:
    out = {"report": report, "period": {"from": d_from, "to": d_to}}
    if report == "pnl":
        return {**out, "rows": pnl_rows(pnl(d_from, d_to))}
    if report == "cash-flow":
        cf = cash_flow(d_from, d_to)
        b = bridge(d_from, d_to)
        return {
            **out, "rows": cash_rows(cf), "unmatched_transfers": cf["unmatched_transfers"],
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
    return {**out, **balance(min(d_to, timezone.localdate()))}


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
