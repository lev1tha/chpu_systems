"""Карго в себестоимости партий (Финансы v3, Ф-3).

Первая партия листа пришла по 140, у второй подорожала доставка — и реально
она обошлась в 160. Раньше карго уходило в общий расход месяца, обе партии
стояли по 140, и маржа второй была завышена на 20 сом с листа.

Карго — отдельный документ (`Supply` с `cargo_for`): у перевозчика свой долг,
свои оплаты и своя дата. Сумма делится по партиям накладной (по сумме строки,
площади или количеству); последняя партия добирает копейки, поэтому доли
складываются ровно в карго.

Карго пришло ПОЗЖЕ накладной, и часть партии уже продали:

* доля, лежащая на остатке, поднимает цену партии — дальше продаётся по новой;
* доля уже ушедшего ложится в себестоимость поправкой (`CargoAdjustment`) датой
  карго; проданного между датой карго и сегодняшним вводом — днём продажи.
  Чеки не переписываются, закрытый месяц не трогается.

Правило, на котором всё держится: доля партии = подорожание её полки +
поправки. Поэтому закуп, склад и себестоимость сходятся до тыйына.
"""
from __future__ import annotations

from collections import defaultdict
from decimal import ROUND_HALF_UP, Decimal

from django.db import transaction
from django.db.models import Max
from django.utils import timezone

from .models import (
    CargoAdjustment,
    CargoShare,
    InventoryLog,
    InventoryLogLot,
    Material,
    Roll,
    Supply,
)
from .supplies import SupplyError

ZERO = Decimal("0")
CENT = Decimal("0.01")
BASES = ("SUM", "AREA", "QTY")


def _q(value) -> Decimal:
    return Decimal(value).quantize(CENT, rounding=ROUND_HALF_UP)


def _label(supply: Supply) -> str:
    return supply.number or f"#{supply.pk}"


def line_weight(line, basis: str) -> Decimal:
    """Вес строки при делении карго."""
    if basis == "SUM":
        return line.cost
    if basis == "AREA":
        return line.quantity
    # Количество — так, как его считает человек: листы, метры, штуки.
    from .supplier_returns import line_unit

    return Decimal(line_unit(line)[2] or 0)


def split_amount(amount: Decimal, weights: list[Decimal]) -> list[Decimal]:
    """Разделить сумму по весам до тыйына; последняя часть добирает остаток."""
    total = sum(weights, ZERO)
    if total <= 0:
        raise SupplyError("Делить карго не по чему: у строк накладной нулевые значения. Выберите другой способ.")
    parts = [_q(amount * w / total) for w in weights[:-1]]
    return parts + [amount - sum(parts, ZERO)]


def book_adjustment(roll, amount, day, *, cargo=None, receipt=None, note=""):
    amount = _q(amount)
    if not amount:
        return None
    return CargoAdjustment.objects.create(
        cargo=cargo, roll=roll, material_id=roll.material_id, receipt=receipt,
        happened_on=day, amount=amount, note=note[:255],
    )


def _moves(roll: Roll, *, after_log=None):
    """[(день, чек, сколько ушло)] по журналу склада; минус — вернулось."""
    logs = InventoryLogLot.objects.filter(roll=roll)
    bare = InventoryLog.objects.filter(roll=roll, lot_moves__isnull=True).exclude(
        type=InventoryLog.Type.SUPPLY).exclude(quantity_changed=0)
    if after_log is not None:
        logs = logs.filter(log_id__gt=after_log)
        bare = bare.filter(id__gt=after_log)
    rows = list(logs.values_list("log__happened_at", "log__receipt_id", "area"))
    rows += list(bare.values_list("happened_at", "receipt_id", "quantity_changed"))
    return [(timezone.localtime(at).date(), rid, -area) for at, rid, area in rows]


def _spread(roll, share, total, moves, day, gone) -> dict:
    """{(день, чек): сумма} — разложить `total` по движениям партии. Что
    журналом не объяснено (старые движения), — днём карго."""
    by_key = defaultdict(lambda: ZERO)
    seen = ZERO
    for moved_on, receipt_id, area in moves:
        by_key[(max(moved_on, day), receipt_id)] += area
        seen += area
    by_key[(day, None)] += gone - seen
    out = {k: _q(share * v / roll.initial_area) for k, v in by_key.items()}
    out[(day, None)] += total - sum(out.values(), ZERO)
    return {k: v for k, v in out.items() if v}


def _sync_purchase_price(material_id) -> None:
    """Закупочная цена карточки — себестоимость единицы САМОЙ СВЕЖЕЙ партии."""
    latest = Roll.objects.filter(material_id=material_id).order_by("-received_at", "-id").first()
    if latest is not None and latest.initial_area:
        Material.objects.filter(pk=material_id).update(purchase_price=latest.cost_per_sqm)


@transaction.atomic
def post_cargo(supply: Supply, *, amount, supplier=None, basis="", received_on=None, number="",
               currency="KGS", rate=None, paid_account="", paid_amount=None, note="", user=None) -> Supply:
    """Добавить карго к накладной и разложить его по её партиям.

    `amount` — в валюте `currency`. `paid_account` пусто — в долг перевозчику;
    указан — оплачено сразу (`paid_amount` сом, по умолчанию вся сумма)."""
    from finance import cash
    from finance.models import FinanceSettings
    from finance.periods import ensure_open

    supply = Supply.objects.select_for_update().get(pk=supply.pk)
    if supply.is_cargo:
        raise SupplyError("Карго добавляют к накладной с товаром, а не к другому карго.")
    if supply.is_opening:
        raise SupplyError("Начальные остатки — склад на дату переезда: доставка уже в их цене.")
    basis = basis or FinanceSettings.load().cargo_basis or "SUM"
    if basis not in BASES:
        raise SupplyError("Неизвестный способ деления карго.")
    try:
        amount = _q(Decimal(str(amount)))
        rate = Decimal(str(rate)) if rate not in (None, "") else Decimal("1")
    except ArithmeticError:
        raise SupplyError("Некорректная сумма карго.")
    if not amount.is_finite() or amount <= 0:
        raise SupplyError("Сумма карго должна быть больше нуля.")
    currency = currency or "KGS"
    if currency not in Supply.CURRENCIES:
        raise SupplyError("Неизвестная валюта карго.")
    if currency == "KGS":
        rate, amount_fc = Decimal("1"), None
    else:
        if rate <= 0 or rate == 1:
            raise SupplyError("Укажите курс валюты карго.")
        amount_fc, amount = amount, _q(amount * rate)
    day = received_on or max(supply.received_on, timezone.localdate())
    if day > timezone.localdate():
        raise SupplyError("Дата карго не может быть в будущем.")
    if day < supply.received_on:
        raise SupplyError("Карго не может быть раньше самой накладной.")
    ensure_open(day, "Добавить карго этой датой")
    if paid_account and paid_account not in ("CASH", "BANK"):
        raise SupplyError("Укажите, чем платили за карго: наличными или с банка.")
    paid = ZERO
    if paid_account:
        paid = _q(Decimal(str(paid_amount))) if paid_amount not in (None, "") else amount
        if paid <= 0 or paid > amount:
            raise SupplyError("Оплата карго должна быть больше нуля и не больше его суммы.")

    # Партии накладной — под замком до расчёта.
    lines = [ln for ln in supply.lines.select_related("material", "roll") if ln.roll_id]
    if not lines:
        raise SupplyError("В накладной нет партий, на которые можно разложить карго.")
    rolls = {r.pk: r for r in Roll.objects.select_for_update().filter(pk__in=[ln.roll_id for ln in lines])}
    parts = split_amount(amount, [line_weight(ln, basis) for ln in lines])

    cargo = Supply.objects.create(
        number=number[:64], supplier=supplier, received_on=day, note=note[:255], created_by=user,
        cargo_for=supply, cargo_amount=amount, cargo_amount_fc=amount_fc, cargo_basis=basis,
        currency=currency, rate=rate, paid_amount=paid, paid_account=paid_account,
    )
    last_log = InventoryLog.objects.aggregate(m=Max("id"))["m"] or 0
    text = f"Доначислено карго по накладной {_label(supply)}"
    for line, part in zip(lines, parts):
        if part:
            _add_share(cargo, line, rolls[line.roll_id], part, day, last_log, text)
    for material_id in {ln.material_id for ln in lines}:
        _sync_purchase_price(material_id)
    if paid:
        cash.supplier_paid(
            paid, paid_account, supply=cargo, happened_on=day, user=user,
            note=f"Карго к накладной {_label(supply)}" + (f" · {supplier.name}" if supplier else ""),
        )
    return cargo


def _add_share(cargo, line, roll, part, day, last_log, text):
    from sales.models import TransactionItemLot

    # Проданному до карго запоминаем цену ДО него — возврат посчитает разницу.
    for use in TransactionItemLot.objects.filter(roll=roll, cost__isnull=True):
        use.cost = _q(roll.cost_of(use.area))
        use.save(update_fields=["cost"])
    before = roll.shelf_value(roll.remaining_area)
    roll.cargo_cost = (roll.cargo_cost or ZERO) + part
    roll.save(update_fields=["cargo_cost"])
    to_stock = roll.shelf_value(roll.remaining_area) - before
    to_cogs = part - to_stock
    CargoShare.objects.create(
        cargo=cargo, line=line, roll=roll, amount=part, to_stock=to_stock, to_cogs=to_cogs,
        last_log_id=last_log,
    )
    gone = roll.initial_area - roll.remaining_area
    if not gone and not to_cogs:
        return
    rows = _spread(roll, part, to_cogs, _moves(roll), day, gone)
    CargoAdjustment.objects.bulk_create(
        CargoAdjustment(cargo=cargo, roll=roll, material_id=roll.material_id, receipt_id=rid,
                        happened_on=on, amount=value, note=text[:255])
        for (on, rid), value in rows.items()
    )


@transaction.atomic
def release_cargo(cargo: Supply, *, user=None) -> None:
    """Снять карго с партий: цена возвращается к прежней, поправки уходят.

    Если после проведения карго из партии продавали, карго уже сидит в
    себестоимости тех чеков — чеки не переписываем, а снимаем его обратной
    поправкой теми же днями."""
    from finance.periods import ensure_open

    ensure_open(cargo.received_on, "Удалить карго этой даты")
    text = f"Карго {_label(cargo)} удалено"
    materials = set()
    for share in cargo.cargo_shares.select_related("roll"):
        roll = Roll.objects.select_for_update().get(pk=share.roll_id)
        before = roll.shelf_value(roll.remaining_area)
        roll.cargo_cost -= share.amount
        roll.save(update_fields=["cargo_cost"])
        on_shelf = before - roll.shelf_value(roll.remaining_area)
        booked = sum(
            cargo.cargo_adjustments.filter(roll=roll).values_list("amount", flat=True), ZERO)
        left = share.amount - on_shelf - booked
        moves = _moves(roll, after_log=share.last_log_id)
        if left or moves:
            gone = sum((a for *_x, a in moves), ZERO)
            rows = _spread(roll, share.amount, left, moves, cargo.received_on, gone)
            for (on, rid), value in rows.items():
                CargoAdjustment.objects.create(
                    roll=roll, material_id=roll.material_id, receipt_id=rid, happened_on=on,
                    amount=-value, note=text[:255],
                )
        materials.add(roll.material_id)
    cargo.cargo_adjustments.all().delete()
    cargo.cargo_shares.all().delete()
    for material_id in materials:
        _sync_purchase_price(material_id)


# --- Возврат проданного на полку -------------------------------------------------


def restore_gap(item) -> list:
    """[(партия, сумма)] — на сколько полка подорожает больше, чем снимется с
    себестоимости, если вернуть строку. Считать ДО возврата: он стирает записи
    о партиях. Пусто, если карго у партий не было."""
    uses = [u for u in item.lot_uses.select_related("roll") if u.roll_id and u.cost is not None]
    if not uses:
        return []
    ids = {u.roll_id for u in uses}
    touched = {pk for pk in CargoShare.objects.filter(roll_id__in=ids).values_list("roll_id", flat=True)}
    touched |= {pk for pk in CargoAdjustment.objects.filter(roll_id__in=ids).values_list("roll_id", flat=True)}
    out = []
    for use in uses:
        if use.roll_id in touched:
            gap = _q(use.roll.cost_of(use.area)) - use.cost
            if abs(gap) > Decimal("0.05"):      # меньше — копейки округления, не карго
                out.append((use.roll, gap))
    return out


def book_restore_gap(rows, receipt) -> None:
    today = timezone.localdate()
    for roll, gap in rows:
        book_adjustment(roll, -gap, today, receipt=receipt,
                        note=f"Карго вернувшегося товара, чек {receipt.order_number or receipt.pk}")
