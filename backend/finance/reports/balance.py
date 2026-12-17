"""Баланс на дату: что есть у цеха и откуда это взялось (Финансы v3, Ф-1).

    Активы = Обязательства + Капитал

Отдельного учёта у Баланса нет: он собран из тех же чисел, что остальные формы.
Прибыль — ОПиУ с начала учёта, деньги — кассовая книга, а недостающие остатки
(долг поставщикам, начисленное и не выплаченное, налог) — строки Сверки за весь
период: изменение «с нуля» и есть остаток.

Разойтись он может в двух местах, и оба видны строкой «Не сходится на N сом»:

* склад «должен лежать» (пришло − ушло) против склада по партиям: остаток,
  заведённый инвентаризацией без прихода, приход без цены;
* «Не объяснено» Сверки: сами записи спорят друг с другом.
"""
from __future__ import annotations

from datetime import date
from decimal import Decimal

from django.utils import timezone

from ..models import CashEntry
from ..periods import month_start
from . import depreciation
from .bridge import _openings, _sum_between, bridge, client_positions, unconfirmed_totals
from .cashflow import _balances
from .investors import investor_liability
from .money import ZERO, q2, total
from .pnl import earliest_day, pnl
from .scope import once, report_scope

A = CashEntry.Article


def article_total(article, upto) -> Decimal:
    """Приход минус расход по статье кассы на конец дня."""
    rows = once("cash_by_article", lambda: list(
        CashEntry.objects.values_list("article", "kind", "amount", "happened_on")))
    return total(
        (amount if kind == CashEntry.Kind.IN else -amount)
        for art, kind, amount, on in rows if art == article and on <= upto
    )


def opening_clients(day) -> dict:
    """Входящие остатки клиентов на день: внесённые долги и авансы и сколько
    из них ещё не закрыто."""
    from clients.models import OpeningBalance
    from clients.opening import opening_advance_uses, opening_cash_entry_ids

    debts = advances = ZERO
    for kind, amount in OpeningBalance.objects.filter(
        reverted_at__isnull=True, as_of__lte=day,
    ).values_list("kind", "amount"):
        if kind == OpeningBalance.Kind.DEBT:
            debts += amount
        else:
            advances += amount
    paid = total(
        amount if kind == CashEntry.Kind.IN else -amount
        for kind, amount in CashEntry.objects.filter(
            pk__in=opening_cash_entry_ids(), happened_on__lte=day).values_list("kind", "amount")
    )
    used = total(a for _c, on, a in opening_advance_uses() if on <= day)
    return {"debts": debts, "advances": advances, "debts_left": debts - paid, "advances_left": advances - used}


def equipment(day) -> list[dict]:
    """Активы цеха с остаточной стоимостью на конец дня."""
    month = month_start(day)
    rows = []
    for entry in depreciation.capitalized_entries().filter(spent_at__lte=day):
        charged = ZERO
        for m, (regular, disposal) in depreciation.schedule(entry).items():
            if m < month:
                charged += regular + disposal
            elif m == month:
                # Амортизация месяца идёт поровну по дням, списание — последним:
                # тем же правилом, что в ОПиУ, иначе середина месяца не сходится.
                from .money import split_evenly
                from .pnl import days_of

                days = days_of(month)
                charged += total(split_evenly(regular, len(days))[:day.day])
                if day == days[-1]:
                    charged += disposal
        rows.append({"entry": entry, "cost": entry.amount, "charged": charged, "left": entry.amount - charged})
    return rows


def supplier_sides(day) -> tuple:
    """(долг поставщикам, авансы у поставщиков). Сегодня — карточками; на
    прошлый день известно только общее сальдо."""
    from .bridge import supplier_position
    from .summary import supplier_advances, supplier_debts

    net = supplier_position(day)
    if day >= timezone.localdate():
        owe, credit = supplier_debts()["total"], supplier_advances()["total"]
        if abs(owe - credit - net) < 1:      # до сома: карточки и сальдо — одно число
            return net + credit, credit
    return (net, ZERO) if net >= 0 else (ZERO, -net)


@report_scope
def balance(day=None) -> dict:
    from finance.material_sheet import opening_stock_in_period, purchases_from_stock
    from warehouse.models import stock_value_total

    day = day or timezone.localdate()
    start = min(earliest_day() or day, day)
    b = bridge(start, day)
    line = {row["key"]: row["amount"] for row in b["lines"]}
    p = pnl(start, day)

    cash = _balances(day)
    cash_total = total(cash.values())
    stock = q2(stock_value_total(day))
    opening_stock = q2(opening_stock_in_period(None, day))
    receivable, held = client_positions([day])[day]
    waiting, shipped = unconfirmed_totals(day)
    opening = opening_clients(day)
    supplier_debt, supplier_advance = supplier_sides(day)
    supplier_opening = _sum_between(_openings(), None, day)

    assets = equipment(day)
    equipment_left = total(r["left"] for r in assets)
    opening_equipment = total(r["cost"] for r in assets if r["entry"].is_opening)
    bought = total(r["cost"] for r in assets) - opening_equipment
    equipment_debt = bought + line["capex"]        # capex — деньги, с минусом

    loans = article_total(A.LOAN_IN, day) + article_total(A.LOAN_OUT, day)
    investors = investor_liability(day)
    investor_debt = total(r["debt"] for r in investors)
    investor_profit = total(r["extra"] for r in investors)

    def sides(value):
        """Обязательство с минусом — это актив: заплатили вперёд."""
        return (value, ZERO) if value >= 0 else (ZERO, -value)

    accrued, accrued_ahead = sides(line["accrued"])
    tax, tax_ahead = sides(line["tax_payable"])
    loans_owed, loans_given = sides(loans)
    investors_owed, investors_ahead = sides(investor_debt)
    equipment_owed, equipment_ahead = sides(equipment_debt)

    asset_rows = [
        ("cash", "Деньги: касса и банк", cash_total),
        # Внесена одна половина перевода касса ↔ банк: деньги ушли, но не пришли.
        ("transit", "Деньги в пути (перевод без пары)", -article_total(A.TRANSFER, day)),
        ("stock", "Склад по себестоимости (с карго)", stock),
        ("receivables", "Долги клиентов", receivable + opening["debts_left"] - line["written_off"]),
        ("shipped", "Товар, отданный по неоплаченным счетам", shipped),
        ("supplier_advances", "Авансы поставщикам", supplier_advance),
        ("equipment", "Оборудование и цех (за вычетом износа)", equipment_left),
        ("prepaid", "Расходы, оплаченные вперёд", accrued_ahead),
        ("tax_ahead", "Налог, уплаченный вперёд", tax_ahead),
        ("equipment_ahead", "Предоплата за оборудование", equipment_ahead),
        ("loans_given", "Займы выданные", loans_given),
        ("investors_ahead", "Аванс участникам", investors_ahead),
    ]
    liability_rows = [
        ("payables", "Долг поставщикам", supplier_debt),
        ("accrued", "Зарплата и расходы к оплате", accrued),
        ("tax_payable", "Налог к уплате", tax),
        ("unconfirmed", "Продажи по счёту: выручка ждёт оплаты", waiting),
        ("client_money", "Авансы клиентов и сдача (ещё не выручка)", held + opening["advances_left"]),
        ("equipment_debt", "Долг за оборудование", equipment_owed),
        ("loans", "Займы и кредиты", loans_owed),
        ("investors", "Участникам: вложенное и доля в прибыли", investors_owed),
    ]
    dividends = -article_total(A.DIVIDEND, day)
    withdrawals = -article_total(A.OWNER_OUT, day)
    contributed = (
        article_total(A.DEPOSIT, day) + article_total(A.OPENING, day) + opening_stock + opening_equipment
        + opening["debts"] - opening["advances"] - supplier_opening
    )
    retained = p["net_profit"] - dividends - investor_profit
    equity_rows = [
        ("owner_in", "Вложения владельца и начальные остатки", contributed),
        ("retained", "Нераспределённая прибыль", retained),
        ("withdrawals", "Изъятия владельца", -withdrawals),
        ("other", "Прочие движения кассы", line["other"]),
    ]

    def full(rows):
        return [{"key": k, "label": label, "amount": v} for k, label, v in rows]

    def build(rows, always=()):
        return [{"key": k, "label": label, "amount": v} for k, label, v in rows if v or k in always]

    assets_total = total(v for *_x, v in asset_rows)
    liabilities_total = total(v for *_x, v in liability_rows)
    equity_total = total(v for *_x, v in equity_rows)
    gap = assets_total - liabilities_total - equity_total
    book_stock = opening_stock + q2(purchases_from_stock(None, day)) - p["cogs_total"]
    stock_gap = stock + shipped - book_stock
    parts = [
        {"key": "stock_gap", "label": "Склад: лежит больше (+) или меньше (−), чем пришло минус ушло",
         "amount": stock_gap},
        {"key": "unexplained", "label": "Записи спорят друг с другом («Не объяснено» в сверке)",
         "amount": line["unexplained"]},
    ]
    rest = gap - stock_gap - line["unexplained"]
    if rest:
        parts.append({"key": "rest", "label": "Округление и прочее", "amount": rest})
    return {
        "as_of": day,
        "assets": build(asset_rows, ("cash", "stock", "receivables")),
        "liabilities": build(liability_rows, ("payables",)),
        "equity": build(equity_rows, ("owner_in", "retained")),
        # Все строки, и нулевые: по ним Баланс сравнивает начало периода с концом.
        "full": {"assets": full(asset_rows), "liabilities": full(liability_rows), "equity": full(equity_rows)},
        "assets_total": assets_total, "liabilities_total": liabilities_total, "equity_total": equity_total,
        "sources_total": liabilities_total + equity_total,
        "gap": gap, "balanced": abs(gap) < 1,
        "gap_parts": [x for x in parts if x["amount"]],
        "cash_by_account": [
            {"account": acc, "label": str(dict(CashEntry.Account.choices)[acc]), "amount": v}
            for acc, v in cash.items()
        ],
        "net_profit": p["net_profit"], "dividends": dividends, "withdrawals": withdrawals,
        "investor_profit": investor_profit, "retained": retained,
        "receivables": receivable + opening["debts_left"] - line["written_off"],
        "owed_by_us": liabilities_total,
        "start": start,
    }


@report_scope
def available_profit(day: date | None = None) -> dict:
    """Сколько прибыли можно распределить дивидендами на день."""
    day = day or timezone.localdate()
    start = min(earliest_day() or day, day)
    net = pnl(start, day)["net_profit"]
    paid = -article_total(A.DIVIDEND, day)
    investors = total(r["extra"] for r in investor_liability(day))
    left = net - paid - investors
    return {"as_of": day, "net_profit": net, "dividends": paid, "investor_profit": investors,
            "retained": left, "available": max(left, ZERO)}
