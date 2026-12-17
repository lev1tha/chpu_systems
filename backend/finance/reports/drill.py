"""«Из чего сложилось»: операции под любой цифрой отчёта (Финансы v3, Ф-5).

Одно правило: **сумма строк детализации равна цифре, по которой кликнули**.
Если записи спорят между собой, разница стоит последней строкой «Не разложено»
— её не прячем (`exact: false`). Строка ведёт либо в документ (`link`), либо
глубже — в другую строку отчёта (`drill`).
"""
from __future__ import annotations

from collections import defaultdict
from datetime import timedelta
from decimal import Decimal

from django.utils import timezone

from sales import reporting
from sales.models import Receipt, TransactionItem

from .. import chart
from ..models import CashEntry, ExpenseKind
from ..periods import add_months, local_day, month_end, month_start
from . import depreciation
from .balance import balance, equipment, opening_clients
from .bridge import (
    unconfirmed_on,
    _fx_settled, _is_supplier_payment, _openings, _sum_between, positions_by_group,
)
from .cashflow import _balances, cash_flow, classify, entries
from .investors import investor_liability
from .money import ZERO, q2, split_evenly, total
from .pnl import (
    BLOCK_LABELS,
    _expenses_of, cargo_adjustments, days_of, entry_days, losses_qs, manual_cash_expenses, month_alloc,
    months_in, pnl, surplus_qs,
)
from .scope import report_scope

A = CashEntry.Article
T = TransactionItem.Type


class UnknownLine(Exception):
    """Такой строки в отчёте нет."""


def _r(label, amount, *, date=None, who="", link=None, drill=None, note=""):
    return {"date": date, "label": label, "who": who, "amount": amount,
            "link": link, "drill": drill, "note": note}


def _link(kind, pk):
    return {"type": kind, "id": str(pk)}


def _client(receipt):
    return receipt.client.display_name if receipt.client_id else "без клиента"


def _receipt_row(receipt, amount, day, note=""):
    return _r(f"Чек №{receipt.order_number or receipt.pk}", amount, date=day, who=_client(receipt),
              link=_link("receipt", receipt.pk), note=note)


# --- Прибыль ------------------------------------------------------------------------


def _line_rows(d_from, d_to, value, **flt) -> list:
    """Строки чеков периода тем же правилом, что ОПиУ: проданное + возвращённое
    позже − возвращённое в периоде; по чеку и дню одной строкой."""
    base = reporting._between(
        reporting.sold_lines(TransactionItem.objects.filter(is_returned=False, **flt)),
        reporting.LINE_SOLD_ON, d_from, d_to)
    parts = (
        (base, 1, "receipt"), (reporting.added_back(d_from, d_to).filter(**flt), 1, "receipt"),
        (reporting.returned_lines(d_from, d_to).filter(**flt), -1, "item"),
    )
    sums, receipts = defaultdict(lambda: ZERO), {}
    for qs, sign, source in parts:
        for it in qs.select_related("receipt__client"):
            day = local_day(it.returned_at if source == "item" else it.receipt.revenue_recognized_at)
            sums[(day, it.receipt_id, sign)] += sign * value(it)
            receipts[it.receipt_id] = it.receipt
    return [
        _receipt_row(receipts[rid], v, day, "возврат" if sign < 0 else "")
        for (day, rid, sign), v in sums.items() if v
    ]


def _sold(it):
    return it.sold_total


def _cost(it):
    return -(it.cost_total or ZERO)


def cargo_in_cogs(d_from, d_to) -> list:
    """Сколько карго сидит в себестоимости проданного за период: в цене партий,
    из которых продавали, плюс доначисленное позже."""
    from sales.models import TransactionItemLot

    rows = []
    sold = reporting._between(
        reporting.sold_lines(TransactionItem.objects.filter(is_returned=False)), reporting.LINE_SOLD_ON, d_from, d_to)
    for use in TransactionItemLot.objects.filter(
        item__in=sold.values("pk"), roll__cargo_cost__gt=0, cost__isnull=False,
    ).select_related("item__receipt__client", "roll"):
        bought = use.roll.purchase_cost * use.area / use.roll.initial_area if use.roll.initial_area else ZERO
        part = q2(use.cost - bought)
        if part > Decimal("0.02"):
            rows.append(_receipt_row(use.item.receipt, part, local_day(use.item.receipt.revenue_recognized_at)))
    for adj in cargo_adjustments(d_from, d_to).select_related("material", "cargo"):
        rows.append(_cargo_row(adj, 1))
    return rows


def _cargo_row(adj, sign):
    return _r(adj.note or "Доначислено карго", sign * adj.amount, date=adj.happened_on, who=adj.material.name,
              link=_link("supply", adj.cargo.cargo_for_id) if adj.cargo_id else _link("material", adj.material_id))


def _expense_link(entry):
    if hasattr(entry, "payroll_accrual"):
        return _link("payroll", entry.pk)
    return _link("expense", entry.pk)


def _expense_rows(d_from, d_to, pnl_line, kind_id=None) -> list:
    rows = []
    for month in months_in(d_from, d_to):
        days = days_of(month)
        for e in _expenses_of(month, days[-1]):
            if chart.for_expense(e).pnl != pnl_line or (kind_id and e.kind_id != kind_id):
                continue
            part = total(v for day, v in entry_days(e, days) if d_from <= day <= d_to)
            if part:
                note = "" if part == e.amount else f"доля периода от {e.amount}"
                rows.append(_r(e.name or e.kind.name, -part, date=e.spent_at, who=e.kind.name,
                               link=_expense_link(e), note=note))
    return rows


def _depreciation_rows(d_from, d_to, disposal=False) -> list:
    rows = []
    for e in depreciation.capitalized_entries():
        value = ZERO
        for month, (regular, out) in depreciation.schedule(e).items():
            days = days_of(month)
            if days[-1] < d_from or month > d_to:
                continue
            if disposal:
                value += out if d_from <= days[-1] <= d_to else ZERO
            else:
                value += total(v for day, v in zip(days, split_evenly(regular, len(days))) if d_from <= day <= d_to)
        if value:
            rows.append(_r(e.name or e.kind.name, -value, date=e.spent_at, who=f"куплено за {e.amount}",
                           link=_link("expense", e.pk)))
    return rows


def _tax_rows(d_from, d_to) -> list:
    rows = []
    for month in months_in(d_from, d_to):
        for day, v in sorted(month_alloc(month)["tax"].items()):
            if v and d_from <= day <= d_to:
                rows.append(_r("Налог с выручки дня", -v, date=day))
    return rows


def _log_rows(d_from, d_to) -> list:
    rows = []
    for qs, sign in ((losses_qs(d_from, d_to).filter(cost__isnull=False), -1), (surplus_qs(d_from, d_to), 1)):
        for log in qs.select_related("material"):
            rows.append(_r(log.material.name, sign * log.cost, date=local_day(log.happened_at),
                           who=log.get_type_display(), link=_link("material", log.material_id), note=log.reason or ""))
    return rows


def _cash_row(e, amount=None):
    place = classify(e)
    who = e.counterparty or (e.participant.name if e.participant_id else "")
    if e.receipt_id:
        link, who = _link("receipt", e.receipt_id), who or _client(e.receipt)
        label = f"{e.get_article_display()} · чек №{e.receipt.order_number or ''}".strip()
    elif e.supply_id:
        link = _link("supply", e.supply.cargo_for_id or e.supply_id)
        who = who or (e.supply.supplier.name if e.supply.supplier_id else "")
        label = f"{'Карго' if e.supply.is_cargo else 'Накладная'} {e.supply.number or f'#{e.supply_id}'}"
    elif e.expense_id:
        link, label = _expense_link(e.expense), e.expense.name or e.expense.kind.name
        who = who or e.expense.kind.name
    else:
        link, label = _link("cash", e.pk), e.note or (place[2] if place else e.get_article_display())
    return _r(label, e.signed_amount if amount is None else amount, date=e.happened_on,
              who=who, link=link, note=e.get_account_display())


def _cash_entries(d_from, d_to):
    return entries(d_from, d_to).select_related(
        "expense__kind", "expense__payroll_accrual", "receipt__client", "supply__supplier", "participant")


def _pnl(line, d_from, d_to):
    p = pnl(d_from, d_to)
    warranty = {"receipt__is_warranty": True}

    def sub(key, label, amount):
        return _r(label, amount, drill={"report": "pnl", "line": key})

    def cost_rows(**flt):
        # Вся себестоимость строк минус гарантийная — как в ОПиУ.
        return _line_rows(d_from, d_to, _cost, receipt__is_warranty=False, **flt)

    if line == "revenue":
        rows = _line_rows(d_from, d_to, _sold)
        return "Выручка", p["revenue"], rows
    if line == "revenue_material":
        return "Выручка: материал", p[line], _line_rows(d_from, d_to, _sold, type=T.MATERIAL)
    if line == "revenue_cutting":
        return "Выручка: резка", p[line], _line_rows(d_from, d_to, _sold, type=T.SERVICE, service__kind="CUTTING")
    if line == "revenue_other":
        cut = {(r["date"], r["link"]["id"], r["note"]): r["amount"] for r in
               _line_rows(d_from, d_to, _sold, type=T.SERVICE, service__kind="CUTTING")}
        rows = []
        for r in _line_rows(d_from, d_to, _sold, type=T.SERVICE):
            left = r["amount"] - cut.get((r["date"], r["link"]["id"], r["note"]), ZERO)
            if left:
                rows.append({**r, "amount": left})
        return "Выручка: прочие работы", p[line], rows
    if line == "cogs":
        return "Себестоимость проданного", -p["cogs_total"], [r for r in (
            sub("cogs_material", "Материал", -p["cogs_material"]),
            sub("cogs_services", "Расходники услуг", -p["cogs_services"]),
            sub("cogs_warranty", "Гарантийные переделки", -p["cogs_warranty"]),
            sub("cogs_cargo", "Доначислено карго", -p["cogs_cargo"]),
            sub("losses", "Потери материала", -p["losses"]),
        ) if r["amount"]]
    if line == "cogs_material":
        return "Себестоимость материала", -p[line], cost_rows(type=T.MATERIAL)
    if line == "cogs_services":
        return "Расходники услуг", -p[line], cost_rows(type=T.SERVICE)
    if line == "cogs_warranty":
        return "Гарантийные переделки", -p[line], _line_rows(d_from, d_to, _cost, **warranty)
    if line == "cogs_cargo":
        return "Доначислено карго по проданному", -p[line], [
            _cargo_row(a, -1) for a in cargo_adjustments(d_from, d_to).select_related("material", "cargo")]
    if line == "cargo_in_cogs":
        rows = [{**r, "amount": -r["amount"]} for r in cargo_in_cogs(d_from, d_to)]
        return "Карго в себестоимости", total(r["amount"] for r in rows), rows
    if line == "losses":
        return "Потери материала", -p[line], _log_rows(d_from, d_to)
    if line == "gross":
        return "Валовая прибыль", p["gross_profit"], [
            sub("revenue", "Выручка", p["revenue"]), sub("cogs", "Себестоимость", -p["cogs_total"])]
    if line == "opex":
        return "Расходы цеха", -p["opex"]["total"], [
            sub(f"opex:{b['block']}", b["label"], -b["total"]) for b in p["opex"]["blocks"]]
    if line.startswith("opex:"):
        block = next((b for b in p["opex"]["blocks"] if b["block"] == line[5:]), None)
        if block is None:
            if line[5:] not in BLOCK_LABELS:
                raise UnknownLine(line)
            return BLOCK_LABELS[line[5:]], ZERO, []
        return block["label"], -block["total"], [
            sub(f"kind:{r['kind_id']}", r["name"], -r["amount"]) for r in block["rows"]]
    if line.startswith("kind:") and line[5:].isdigit():
        kind = ExpenseKind.objects.filter(pk=int(line[5:])).first()
        if kind is None:
            raise UnknownLine(line)
        value = total(r["amount"] for b in p["opex"]["blocks"] for r in b["rows"] if r["kind_id"] == kind.pk)
        return kind.name, -value, _expense_rows(d_from, d_to, chart.OPEX, kind.pk)
    if line == "opex_cash_manual":
        rows = [_cash_row(e) for e in _cash_entries(d_from, d_to)
                if e.article in (A.EXPENSE, A.SALARY) and not e.expense_id]
        return "Расходы, внесённые прямо в кассе", -manual_cash_expenses(d_from, d_to), rows
    if line == "cash_count":
        rows = [_cash_row(e) for e in _cash_entries(d_from, d_to) if e.article == A.COUNT]
        return "Недостача / излишек кассы", p[line], rows
    if line == "depreciation":
        return "Амортизация", -p[line], _depreciation_rows(d_from, d_to)
    if line == "disposal":
        return "Списание выбывшего", -p[line], _depreciation_rows(d_from, d_to, disposal=True)
    if line == "interest":
        return "Проценты по займам", -p[line], _expense_rows(d_from, d_to, chart.INTEREST)
    if line == "tax":
        return p["tax_label"], -p[line], _tax_rows(d_from, d_to)
    if line == "dividends_in":
        rows = [_cash_row(e) for e in _cash_entries(d_from, d_to) if e.article == A.DIVIDEND_IN]
        return "Дивиденды полученные", p[line], rows
    above = [
        sub("gross", "Валовая прибыль", p["gross_profit"]), sub("opex", "Расходы цеха", -p["opex"]["total"]),
        sub("opex_cash_manual", "Расходы, внесённые в кассе", -p["opex_cash_manual"]),
        sub("cash_count", "Недостача / излишек кассы", p["cash_count"]),
        sub("depreciation", "Амортизация", -p["depreciation"]), sub("disposal", "Списание выбывшего", -p["disposal"]),
    ]
    if line == "operating":
        return "Операционная прибыль", p["operating_profit"], [r for r in above if r["amount"]]
    if line == "net":
        above += [sub("dividends_in", "Дивиденды полученные", p["dividends_in"]), sub("interest", "Проценты по займам", -p["interest"]), sub("tax", p["tax_label"], -p["tax"])]
        return "Чистая прибыль", p["net_profit"], [r for r in above if r["amount"]]
    raise UnknownLine(line)


# --- Деньги ------------------------------------------------------------------------


def _cash_flow(line, d_from, d_to):
    cf = cash_flow(d_from, d_to)

    def sub(key, label, amount, report="cash-flow"):
        return _r(label, amount, drill={"report": report, "line": key})

    if line in ("opening", "closing"):
        day = d_from - timedelta(days=1) if line == "opening" else d_to
        if line == "closing":
            rows = [sub("opening", "Остаток на начало периода", cf["opening"]),
                    sub("net", "Чистый денежный поток", cf["net_flow"])]
            if cf["sections"][chart.OUTSIDE]["lines"]:
                rows.append(sub("section:outside", chart.CASH_SECTIONS[chart.OUTSIDE], cf["outside"]))
            return "Остаток на конец периода", cf["closing"], rows
        labels = dict(CashEntry.Account.choices)
        return "Остаток на начало периода", cf["opening"], [
            _r(str(labels[acc]), v, date=day, link=_link("cash", "")) for acc, v in _balances(day).items()]
    if line == "net":
        # Инвестиции на экране плюсом, а в потоке — вычитаются: здесь они своим
        # настоящим знаком, иначе итог не сложился бы.
        return "Чистый денежный поток", cf["net_flow"], [
            sub(f"flow:{s}" if s == chart.INVESTING else f"section:{s}",
                "Вложено в активы (вычитается)" if s == chart.INVESTING else chart.CASH_SECTIONS[s], d["total"])
            for s, d in cf["sections"].items() if d["lines"] and s in chart.FLOW_SECTIONS]
    if line == f"flow:{chart.INVESTING}":
        rows = [_cash_row(e) for e in _cash_entries(d_from, d_to) if (classify(e) or [None])[0] == chart.INVESTING]
        return "Вложено в активы (вычитается)", cf["sections"][chart.INVESTING]["total"], rows
    if line == "operating:expenses":
        from .statement import expense_lines

        shop = expense_lines(cf, pnl(d_from, d_to))[1]
        return "Расходы цеха (статьи из ОПиУ)", total(ln["amount"] for ln in shop), [
            sub(f"operating:{ln['key']}", ln["label"], ln["amount"]) for ln in shop]
    if line.startswith("section:"):
        data = cf["sections"].get(line[8:])
        if data is None:
            raise UnknownLine(line)
        return data["label"], chart.shown(line[8:], data["total"]), [
            sub(f"{line[8:]}:{ln['key']}", ln["label"], chart.shown(line[8:], ln["amount"])) for ln in data["lines"]]
    section, _sep, key = line.partition(":")
    if section not in cf["sections"] or not key:
        raise UnknownLine(line)
    rows, label = [], None
    for e in _cash_entries(d_from, d_to):
        place = classify(e)
        if place and place[0] == section and place[1] == key:
            rows.append(_cash_row(e, chart.shown(section, e.signed_amount)))
            label = place[2]
    amount = total(ln["amount"] for ln in cf["sections"][section]["lines"] if ln["key"] == key)
    if label is None and key.startswith("kind:") and key[5:].isdigit():
        label = ExpenseKind.objects.filter(pk=int(key[5:])).values_list("name", flat=True).first()
    return label or "Операции", chart.shown(section, amount), rows


# --- Баланс ------------------------------------------------------------------------


def _by_article(day, *articles):
    return [_cash_row(e) for e in _cash_entries(None, day).filter(article__in=articles)]


def _client_rows(day, sign):
    from clients.models import Client, OpeningBalance

    names = {c.pk: c.display_name for c in Client.objects.all()}
    numbers = dict(Receipt.objects.filter(client__isnull=True).values_list("pk", "order_number"))
    rows = []
    for group, value in positions_by_group([day])[day].items():
        value *= sign
        if value <= 0:
            continue
        if group.startswith("c"):
            pk = int(group[1:])
            rows.append(_r(names.get(pk, "Клиент"), value, link=_link("client", pk)))
        elif group.startswith("r"):
            rid = group[1:]
            number = next((n for pk, n in numbers.items() if str(pk) == rid), None)
            rows.append(_r(f"Чек №{number or rid}", value, who="без клиента", link=_link("receipt", rid)))
        else:
            rows.append(_r("Деньги удалённых чеков", value))
    kind = OpeningBalance.Kind.DEBT if sign > 0 else OpeningBalance.Kind.ADVANCE
    opening = opening_clients(day)
    left = opening["debts_left"] if sign > 0 else opening["advances_left"]
    if left:
        count = OpeningBalance.objects.filter(kind=kind, reverted_at__isnull=True, as_of__lte=day).count()
        rows.append(_r("Остатки, внесённые при переезде", left, who=f"записей: {count}"))
    return rows


def _unconfirmed_rows(day, cost):
    by_receipt = defaultdict(lambda: ZERO)
    receipts = {}
    for it in unconfirmed_on(day):
        receipts[it.receipt_id] = it.receipt
        by_receipt[it.receipt_id] += (it.cost_total or ZERO) if cost else it.sold_total
    return [_receipt_row(receipts[pk], value, local_day(receipts[pk].sold_at)) for pk, value in by_receipt.items()]


def _supplier_rows(day, sign):
    """Сальдо по поставщикам: сегодня — документами, раньше — составом."""
    from finance.material_sheet import purchases_from_stock

    from .summary import supplier_advances, supplier_debts

    if day >= timezone.localdate():
        if sign < 0:
            return [_r(a["supplier"], a["amount"],
                       link=_link("supplier" if a["kind"] == "SUPPLIER" else "supply", a["id"]) if a["kind"] != "LOT" else None)
                    for a in supplier_advances()["rows"]]
        from warehouse.models import Supply

        parents = dict(Supply.objects.filter(cargo_for__isnull=False).values_list("pk", "cargo_for_id"))
        return [
            _r(d["label"], d["debt"], date=d["date"], who=d["supplier"], link=(
                _link("supply", parents.get(d["id"], d["id"])) if d["kind"] == "SUPPLY"
                else _link("supplier", d["id"]) if d["kind"] == "LEDGER" else None))
            for d in supplier_debts()["rows"]
        ]
    paid = total(
        -e.signed_amount for e in entries(None, day) if _is_supplier_payment(e, chart.for_cash_entry(e)))
    return [_r(label, sign * v) for label, v in (
        ("Начальные долги поставщикам", _sum_between(_openings(), None, day)),
        ("Пришло материала и карго", q2(purchases_from_stock(None, day))),
        ("Оплачено поставщикам", -paid),
        ("Курсовая разница", _sum_between(_fx_settled(), None, day)),
    ) if v]


def _accrued_rows(day, start):
    """Начислено расходов минус оплачено — по статьям."""
    owed = defaultdict(lambda: ZERO)
    p = pnl(start, day)
    noncash = set(ExpenseKind.objects.filter(code__in=ExpenseKind.NO_CASH_CODES).values_list("id", flat=True))
    for block in p["opex"]["blocks"]:
        for r in block["rows"]:
            if r["kind_id"] not in noncash:
                owed[r["kind_id"]] += r["amount"]
    for month in months_in(start, day):
        for e in _expenses_of(month, month_end(month)):
            if chart.for_expense(e).pnl == chart.INTEREST:
                owed[e.kind_id] += total(v for d, v in entry_days(e, days_of(month)) if start <= d <= day)
    payroll = ZERO
    for e in entries(None, day):
        mapping = chart.for_cash_entry(e)
        if mapping.cash_section not in chart.FLOW_SECTIONS or _is_supplier_payment(e, mapping):
            continue
        if e.article == A.PAYROLL and not e.expense_id:
            payroll += e.signed_amount
        elif e.expense_id and mapping.pnl in (chart.OPEX, chart.INTEREST):
            owed[e.expense.kind_id] += e.signed_amount
    salary = ExpenseKind.objects.filter(entries__payroll_accrual__isnull=False).values_list("id", flat=True).first()
    if payroll:
        owed[salary] += payroll
    fx = _sum_between(_fx_settled(), None, day)
    if fx:
        owed[ExpenseKind.objects.filter(code="FX_DIFF").values_list("id", flat=True).first()] -= fx
    names = dict(ExpenseKind.objects.values_list("id", "name"))
    return [_r(names.get(k, "Зарплата"), v, who="начислено − оплачено",
               link=_link("payroll", "") if k == salary else None) for k, v in owed.items() if v]


def _tax_paid(day):
    return [_cash_row(e) for e in _cash_entries(None, day)
            if e.expense_id and e.expense.kind.role == ExpenseKind.Role.TAX]


def _balance(line, d_to):
    day = min(d_to, timezone.localdate())
    b = balance(day)
    values = {r["key"]: r for part in ("assets", "liabilities", "equity") for r in b[part]}
    start = b["start"]

    def flip(rows):
        return [{**r, "amount": -r["amount"]} for r in rows]

    if line in ("assets_total", "liabilities_total", "equity_total", "sources_total"):
        parts = {"assets_total": ("assets",), "liabilities_total": ("liabilities",), "equity_total": ("equity",),
                 "sources_total": ("liabilities", "equity")}[line]
        return "Итого", b[line], [
            _r(r["label"], r["amount"], drill={"report": "balance", "line": r["key"]}) for part in parts for r in b[part]]
    if line == "gap":
        return "Не сходится", b["gap"], [_r(g["label"], g["amount"]) for g in b["gap_parts"]]
    if line not in values:
        return "Строка", ZERO, []
    label, amount = values[line]["label"], values[line]["amount"]
    if line == "cash":
        rows = []
        first = month_start(day)
        for acc, v in _balances(first - timedelta(days=1)).items():
            if v:
                rows.append(_r(f"{dict(CashEntry.Account.choices)[acc]} на начало месяца", v,
                               date=first - timedelta(days=1), link=_link("cash", "")))
        rows += [_cash_row(e) for e in _cash_entries(first, day)]
    elif line == "transit":
        rows = flip(_by_article(day, A.TRANSFER))
    elif line == "stock":
        from warehouse.snapshots import _rows as stock_rows

        rows = [_r(r["material"].name, r["value"], link=_link("material", r["material"].pk),
                   who=f"{r['quantity'].normalize():f}") for r in stock_rows(day) if r["value"]]
    elif line == "receivables":
        rows = _client_rows(day, 1)
        written = total(
            r["amount"] for block in pnl(start, day)["opex"]["blocks"] for r in block["rows"]
            if r["kind_id"] in set(ExpenseKind.objects.filter(
                code__in=ExpenseKind.NO_CASH_CODES).values_list("id", flat=True)))
        if written:
            rows.append(_r("Списанные долги", -written))
    elif line in ("unconfirmed", "shipped"):
        rows = _unconfirmed_rows(d_to, line == "shipped")
    elif line == "client_money":
        rows = _client_rows(day, -1)
    elif line == "payables":
        rows = _supplier_rows(day, 1)
    elif line == "supplier_advances":
        rows = _supplier_rows(day, -1)
    elif line == "equipment":
        rows = [_r(r["entry"].name or r["entry"].kind.name, r["left"], date=r["entry"].spent_at,
                   who=f"куплено за {r['cost']}, износ {r['charged']}", link=_link("expense", r["entry"].pk))
                for r in equipment(day) if r["left"]]
    elif line in ("equipment_debt", "equipment_ahead"):
        sign = 1 if line == "equipment_debt" else -1
        paid = defaultdict(lambda: ZERO)
        for e in entries(None, day):
            if e.expense_id and chart.for_cash_entry(e).cash_section == chart.INVESTING:
                paid[e.expense.asset_id or e.expense_id] -= e.signed_amount
        rows = []
        for r in equipment(day):
            left = (ZERO if r["entry"].is_opening else r["cost"]) - paid.pop(r["entry"].pk, ZERO)
            if left:
                rows.append(_r(r["entry"].name or r["entry"].kind.name, sign * left, date=r["entry"].spent_at,
                               link=_link("expense", r["entry"].pk)))
        rows += [_r("Платежи без карточки", -sign * v, link=_link("expense", k)) for k, v in paid.items() if v]
    elif line in ("accrued", "prepaid"):
        rows = _accrued_rows(day, start)
        rows = rows if line == "accrued" else flip(rows)
    elif line in ("tax_payable", "tax_ahead"):
        rows = [_r("Начислено налога", pnl(start, day)["tax"])] + _tax_paid(day)
        rows = rows if line == "tax_payable" else flip(rows)
    elif line in ("loans", "loans_given"):
        rows = _by_article(day, A.LOAN_IN, A.LOAN_OUT)
        rows = rows if line == "loans" else flip(rows)
    elif line in ("investors", "investors_ahead"):
        sign = 1 if line == "investors" else -1
        rows = [_r(t["participant"].name, sign * t["debt"], link=_link("participant", t["participant"].pk),
                   who="внёс − выплачено + доля в прибыли") for t in investor_liability(day) if t["debt"]]
    elif line == "owner_in":
        from finance.material_sheet import opening_stock_in_period

        rows = _by_article(day, A.DEPOSIT, A.OPENING)
        opening = opening_clients(day)
        rows += [_r(name, v) for name, v in (
            ("Начальные остатки склада", q2(opening_stock_in_period(None, day))),
            ("Оборудование, купленное до учёта", total(r["cost"] for r in equipment(day) if r["entry"].is_opening)),
            ("Долги клиентов при переезде", opening["debts"]),
            ("Авансы клиентов при переезде", -opening["advances"]),
            ("Долги поставщикам при переезде", -_sum_between(_openings(), None, day)),
        ) if v]
    elif line == "withdrawals":
        rows = _by_article(day, A.OWNER_OUT)
    elif line == "other":
        rows = [r for e, r in ((e, _cash_row(e)) for e in _cash_entries(None, day)) if
                e.article == A.OTHER and not e.expense_id]
    elif line == "retained":
        rows, month = [], month_start(start)
        while month <= day:
            first, last = max(month, start), min(month_end(month), day)
            value = pnl(first, last)["net_profit"]
            if value:
                rows.append(_r(f"Прибыль {month:%m.%Y}", value, date=last,
                               drill={"report": "pnl", "line": "net", "date_from": first, "date_to": last}))
            month = add_months(month, 1)
        rows += _by_article(day, A.DIVIDEND)
        rows += [_r(f"Доля участника: {t['participant'].name}", -t["extra"],
                    link=_link("participant", t["participant"].pk)) for t in investor_liability(day) if t["extra"]]
    else:
        raise UnknownLine(line)
    return label, amount, rows


@report_scope
def drill(report, line, d_from, d_to) -> dict:
    if report == "pnl":
        title, amount, rows = _pnl(line, d_from, d_to)
    elif report == "cash-flow":
        title, amount, rows = _cash_flow(line, d_from, d_to)
    elif report == "balance":
        title, amount, rows = _balance(line, d_to)
    else:
        raise UnknownLine(report)
    nested = any(r["drill"] for r in rows)
    if not nested:
        rows.sort(key=lambda r: (r["date"] is None, -(r["date"].toordinal() if r["date"] else 0), -abs(r["amount"])))
    rest = amount - total(r["amount"] for r in rows)
    exact = abs(rest) < Decimal("0.01")
    if not exact:
        rows.append(_r("Не разложено по операциям", rest, note="rest"))
    return {"report": report, "line": line, "period": {"from": d_from, "to": d_to},
            "title": str(title), "amount": amount, "rows": rows, "count": len(rows), "exact": exact}


__all__ = ["drill", "UnknownLine", "cargo_in_cogs"]
