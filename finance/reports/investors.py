"""Расчёт с участниками закупок (Финансы v3, Ф-2).

Приход бывает куплен на деньги нескольких человек. Процент за инвестором не
закреплён: он считается из денег, вложенных в каждую накладную
(`warehouse.SupplyStake`), и у каждой партии свой. Продажа берёт материал по
партиям (`TransactionItemLot`), и каждый кусок делится по долям СВОЕЙ партии.

    инвестору = доля × себестоимость + гарантия
              + доля_прибыли × (прибыль − гарантия) − комиссия × доля × выручка

(`Participant` — правило; «сначала вернуть вложенное» — отдельный порядок).
Всё, что не полагается инвесторам, — собственника.

Расчёт живой, ничего не хранится: выручка — сумма строк чека, себестоимость —
партии вместе с карго. Поправили приход, вернули товар, пришло карго — цифры
сдвинулись сами, а уже выплаченное учтётся в следующей выплате.

Расходник услуги (клей из партии инвестора) своей цены продажи не имеет:
инвестору возвращается его себестоимость, прибыли с неё нет. Брак и недостача
показываются отдельно и из денег инвестора сами не вычитаются.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal

from django.utils import timezone

from ..models import CashEntry, Participant
from ..periods import local_day, month_start
from .money import ZERO, pct, q2
from .scope import once, report_scope

A = CashEntry.Article


def _full_months(since: date, upto: date) -> int:
    n = (upto.year - since.year) * 12 + upto.month - since.month
    return max(n - (1 if upto.day < since.day else 0), 0)


def _month_mark(since: date, n: int) -> date:
    """День, которым исполняется n-й полный месяц."""
    import calendar

    index = since.year * 12 + since.month - 1 + n
    year, month = index // 12, index % 12 + 1
    return date(year, month, min(since.day, calendar.monthrange(year, month)[1]))


def line_weights(supply) -> dict:
    """{строка накладной: {участник: доля 0…1}} — свои доли строки или общие."""
    common, own = [], defaultdict(list)
    for stake in supply.stakes.all():
        (own[stake.line_id] if stake.line_id else common).append(stake)

    def normalize(stakes):
        whole = sum((s.amount for s in stakes), ZERO)
        out = defaultdict(lambda: ZERO)
        for s in stakes:
            if whole > 0:
                out[s.participant_id] += s.amount / whole
        return dict(out)

    shared = normalize(common)
    return {ln.pk: normalize(own[ln.pk]) if ln.pk in own else shared for ln in supply.lines.all()}


def _load():
    """Накладные с долями, их партии и куски продаж — один раз на отчёт."""
    from sales.models import Receipt, ReturnedItemLot, TransactionItem, TransactionItemLot
    from warehouse.models import Supply

    supplies = list(
        Supply.objects.filter(stakes__isnull=False).distinct()
        .select_related("supplier").prefetch_related("lines__roll__material", "stakes__participant", "returns__lines")
    )
    lots = {}
    for supply in supplies:
        weights = line_weights(supply)
        for ln in supply.lines.all():
            if ln.roll_id:
                lots[ln.roll_id] = (supply, ln, ln.roll, weights[ln.pk])

    live = list(
        TransactionItemLot.objects.filter(
            item__in=TransactionItemLot.objects.filter(roll_id__in=lots).values("item_id"),
            item__is_returned=False, item__receipt__revenue_recognized_at__isnull=False,
        ).exclude(item__receipt__status=Receipt.Status.CANCELLED).select_related("item__receipt__client")
    )
    gone = list(
        ReturnedItemLot.objects.filter(
            item__in=ReturnedItemLot.objects.filter(roll_id__in=lots).values("item_id"),
            item__is_returned=True, item__receipt__revenue_recognized_at__isnull=False,
        ).select_related("item__receipt__client")
    )
    pieces = []      # (день, знак, партия, площадь, выручка, себестоимость, чек)

    def add(uses, returned):
        by_item = defaultdict(list)
        for use in uses:
            by_item[use.item_id].append(use)
        for rows in by_item.values():
            item = rows[0].item
            whole = sum((u.area for u in rows), ZERO)
            sold = item.sold_total if item.type == TransactionItem.Type.MATERIAL else None
            for use in rows:
                if use.roll_id not in lots or not whole:
                    continue
                roll = lots[use.roll_id][2]
                cost = roll.cost_of(use.area)
                revenue = sold * use.area / whole if sold is not None else cost
                sale_day = local_day(item.receipt.revenue_recognized_at)
                pieces.append((sale_day, 1, use.roll_id, use.area, revenue, cost, item.receipt))
                if returned and item.returned_at:
                    pieces.append((local_day(item.returned_at), -1, use.roll_id, use.area, revenue, cost, item.receipt))

    add(live, False)
    add(gone, True)
    pieces.sort(key=lambda p: p[0])
    return supplies, lots, pieces


def entitle(rule, *, capital, total_cost, segments, guarantee=ZERO, first_pool=None):
    """Что полагается одному инвестору по одной накладной.

    `segments` — [(доля, выручка, себестоимость)] проданных кусков, где доля > 0.
    Возвращает {back, profit, commission, guarantee, due}: вернувшееся вложенное
    и сверх него. `first_pool` — сумма вложений всех «сначала вернуть вложенное»
    этой накладной: выручка на возврат делится между ними."""
    revenue = sum((r for _w, r, _c in segments), ZERO)
    cost = sum((c for _w, _r, c in segments), ZERO)
    commission = rule.commission_percent / 100 * sum((w * r for w, r, _c in segments), ZERO)
    fixed = rule.profit_percent / 100 if rule.profit_percent is not None else None
    if rule.return_order == Participant.ReturnOrder.CAPITAL_FIRST:
        pool = first_pool or capital
        back = min(revenue * capital / pool, capital) if pool else ZERO
        share = fixed if fixed is not None else (capital / total_cost if total_cost else ZERO)
        profit = share * max(revenue - total_cost - guarantee, ZERO)
    else:
        back = sum((w * c for w, _r, c in segments), ZERO)
        raw = sum(((fixed if fixed is not None else w) * (r - c) for w, r, c in segments), ZERO)
        if guarantee > 0:
            # Гарантия платится из прибыли: делится только то, что сверх неё.
            whole = revenue - cost
            profit = raw * (whole - guarantee) / whole if whole > guarantee else ZERO
        else:
            profit = raw
    back = q2(back)
    extra = q2(profit + guarantee - commission)
    return {"back": back, "extra": extra, "guarantee": q2(guarantee), "commission": q2(commission),
            "due": back + extra, "revenue": revenue, "cost": cost}


def _guarantee(rule, capital, since, upto, returned_by) -> Decimal:
    """Гарантированный процент за каждый ПОЛНЫЙ месяц на ещё не вернувшееся."""
    if not rule.guarantee_percent:
        return ZERO
    total = ZERO
    for n in range(1, _full_months(since, upto) + 1):
        left = capital - returned_by(_month_mark(since, n))
        if left <= 0:
            break
        total += left * rule.guarantee_percent / 100
    return total


@report_scope
def settlements(upto=None) -> list[dict]:
    """По каждой накладной с долями — расчёт с каждым участником на день."""
    upto = upto or timezone.localdate()
    return once(("settlements", upto), lambda: _settlements(upto))


def _settlements(upto) -> list[dict]:
    supplies, lots, pieces = once("investor_pieces", _load)
    by_supply = defaultdict(list)
    for piece in pieces:
        if piece[0] <= upto:
            by_supply[lots[piece[2]][0].pk].append(piece)
    out = []
    for supply in supplies:
        if supply.received_on > upto:
            continue
        mine = {pk: lot for pk, lot in lots.items() if lot[0].pk == supply.pk}
        parts = by_supply[supply.pk]
        total_cost = sum((lot[2].full_cost for lot in mine.values()), ZERO)
        members = {s.participant_id: s.participant for s in supply.stakes.all()}
        capital = {
            pid: q2(sum((lot[3].get(pid, ZERO) * lot[2].full_cost for lot in mine.values()), ZERO))
            for pid in members
        }
        first_pool = sum((
            capital[pid] for pid, p in members.items()
            if not p.is_owner and p.return_order == Participant.ReturnOrder.CAPITAL_FIRST
        ), ZERO)
        revenue = sum((sign * r for _d, sign, _l, _a, r, _c, _x in parts), ZERO)
        cost = sum((sign * c for _d, sign, _l, _a, _r, c, _x in parts), ZERO)
        rows, taken = [], ZERO
        for pid, person in sorted(members.items(), key=lambda kv: (kv[1].is_owner, kv[1].name)):
            if person.is_owner:
                continue

            def segments(day, pid=pid):
                return [
                    (mine[l][3][pid], sign * r, sign * c)
                    for d, sign, l, _a, r, c, _x in parts if d <= day and mine[l][3].get(pid)
                ]

            invested_lots = sum((lot[2].full_cost for lot in mine.values() if lot[3].get(pid)), ZERO)

            def returned_by(day, pid=pid, person=person, invested_lots=invested_lots):
                return entitle(person, capital=capital[pid], total_cost=invested_lots,
                               segments=segments(day), first_pool=first_pool)["back"]

            guarantee = _guarantee(person, capital[pid], supply.received_on, upto, returned_by)
            got = entitle(person, capital=capital[pid], total_cost=invested_lots,
                          segments=segments(upto), guarantee=guarantee, first_pool=first_pool)
            taken += got["due"]
            rows.append({"participant": person, "invested": capital[pid],
                         "share": pct(capital[pid], total_cost), **got})
        revenue_total = q2(revenue)
        owner_cost = q2(cost)
        for pid, person in members.items():
            if person.is_owner:
                back = q2(sum((sign * c * mine[l][3].get(pid, ZERO) for _d, sign, l, _a, _r, c, _x in parts), ZERO))
                due = revenue_total - taken
                rows.append({"participant": person, "invested": capital[pid], "share": pct(capital[pid], total_cost),
                             "back": back, "extra": due - back, "guarantee": ZERO, "commission": ZERO, "due": due})
        left = sum((lot[2].remaining_area for lot in mine.values()), ZERO)
        used = sum((lot[2].cost_of(lot[2].initial_area - lot[2].remaining_area) for lot in mine.values()), ZERO)
        returned_to_supplier = sum((
            mine[ln.roll_id][2].cost_of(rl.area)
            for ret in supply.returns.all() if not ret.in_place
            for rl in ret.lines.all() for ln in supply.lines.all()
            if ln.pk == rl.supply_line_id and ln.roll_id in mine
        ), ZERO)
        sold_now = once(("sold_cost", supply.pk), lambda: sum((
            p[1] * p[5] for p in pieces if lots[p[2]][0].pk == supply.pk), ZERO))
        out.append({
            "supply": supply, "total_cost": total_cost, "revenue": revenue_total, "cost": owner_cost,
            "profit": revenue_total - owner_cost, "sold_out": left <= 0,
            # Ушло из партий мимо продаж: брак, недостача.
            "written_off": max(q2(used - sold_now - returned_to_supplier), ZERO) if upto >= timezone.localdate() else ZERO,
            "participants": rows,
        })
    return out


def _cash_totals(upto) -> dict:
    out = defaultdict(lambda: {"paid_in": ZERO, "paid_out": ZERO})
    rows = CashEntry.objects.filter(article__in=[A.INVESTOR_IN, A.INVESTOR_OUT], happened_on__lte=upto)
    for pid, article, kind, amount in rows.values_list("participant_id", "article", "kind", "amount"):
        sign = 1 if kind == CashEntry.Kind.IN else -1
        if article == A.INVESTOR_IN:
            out[pid]["paid_in"] += sign * amount
        else:
            out[pid]["paid_out"] -= sign * amount
    return out


@report_scope
def investor_totals(upto=None) -> list[dict]:
    """По каждому участнику: вложено, вернулось, сверх вложенного, выплачено, к выплате."""
    upto = upto or timezone.localdate()
    cash = _cash_totals(upto)
    full = settlements(upto)
    month_end_before = month_start(upto) - timedelta(days=1)
    earlier = None
    out = []
    for person in Participant.objects.all():
        mine = [(s, r) for s in full for r in s["participants"] if r["participant"].pk == person.pk]
        money = cash[person.pk]
        due = sum((r["due"] for _s, r in mine), ZERO)
        if person.payout == Participant.Payout.MONTH and not person.is_owner:
            if earlier is None:
                earlier = settlements(month_end_before)
            payable = sum((
                r["due"] for s in earlier for r in s["participants"] if r["participant"].pk == person.pk), ZERO)
        elif person.payout == Participant.Payout.END and not person.is_owner:
            payable = sum((r["due"] for s, r in mine if s["sold_out"]), ZERO)
        else:
            payable = due
        out.append({
            "participant": person,
            "invested": sum((r["invested"] for _s, r in mine), ZERO),
            "returned": sum((r["back"] for _s, r in mine), ZERO),
            "extra": sum((r["extra"] for _s, r in mine), ZERO),
            "due": due,
            "paid_in": money["paid_in"], "paid_out": money["paid_out"],
            "left": ZERO if person.is_owner else due - money["paid_out"],
            # По расписанию участника — сколько платить сейчас.
            "payable": ZERO if person.is_owner else payable - money["paid_out"],
            "supplies": len(mine),
        })
    return out


def investor_liability(upto) -> list[dict]:
    """Баланс: что цех должен инвестору = внёс − выплачено + сверх вложенного."""
    return [
        {**t, "debt": t["paid_in"] - t["paid_out"] + t["extra"]}
        for t in investor_totals(upto) if not t["participant"].is_owner
    ]
