"""Пересчёт склада: привести остаток к тому, что лежит на полке.

Один материал, один рулон или весь список разом (D-252) — одной и той же
дорогой: расхождение пишется в журнал операцией «Инвентаризация», у рулона —
ещё и актом промера.
"""
from __future__ import annotations

from decimal import Decimal

from django.db import transaction

from .models import InventoryLog, Material, Roll, RollStocktake
from .rolls import consume_area, has_lots, lots_area, restore_area, stocktake_roll, take_out
from .stock import apply_stock_change
from .waste import _moment

CENT = Decimal("0.01")
TINY = Decimal("0.0001")


class CountError(Exception):
    """Пересчёт записать нельзя — с человеческим объяснением."""


class StaleCount(CountError):
    """Пока считали, остаток в системе изменился."""


def _n(value) -> str:
    return format(Decimal(value).normalize(), "f")


def _delta(now, counted, expected, *, name, unit, approved) -> Decimal:
    """На сколько поправить остаток.

    `expected` — сколько система показывала, когда считали. Изменилось — просим
    пересчитать: иначе продажа между «посчитал» и «записал» стала бы излишком.
    После согласия инвестора (`approved`) переспрашивать некого: к нынешнему
    остатку применяется найденное тогда расхождение.
    """
    if expected is None or abs(now - expected) <= TINY:
        return counted - now
    if approved:
        return counted - expected
    raise StaleCount(
        f"«{name}»: пока вы считали, остаток изменился — было {_n(expected)} {unit}, стало {_n(now)} {unit}. "
        "Проверьте полку ещё раз."
    )


@transaction.atomic
def count_material(material, counted, *, expected=None, reason="", day=None, user=None, approved=False) -> Decimal:
    """Остаток материала = пересчитанному. → расхождение в единицах материала."""
    material = Material.objects.select_for_update().get(pk=material.pk)
    if material.sells_by_metre:
        # Рулон меряют рулеткой ПО РУЛОНАМ и в метрах. Общее число в кв.м гнало бы
        # расхождение через FIFO — списало бы полтора метра со СТАРЕЙШЕГО рулона,
        # хотя промеряли рулон №23. «Хвост сверх партий» сводит `reconcile-lots`.
        in_lots = lots_area(material)
        text = (
            f"«{material.name}» — рулонный материал, общим числом в кв.м его не пересчитать. "
            "Промерьте каждый рулон: «Пересчитать» в карточке материала."
        )
        if material.quantity != in_lots:
            text += (
                f" Остаток по материалу ({material.quantity} кв.м) расходится с суммой рулонов "
                f"({in_lots} кв.м) — сведите его кнопкой «Свести с рулонами»."
            )
        raise CountError(text)
    now = material.quantity or Decimal("0")
    unit = "кв.м" if material.is_roll_material else material.get_unit_display()
    delta = _delta(now, Decimal(counted), expected, name=material.name, unit=unit, approved=approved)
    if not delta:
        return delta
    reason = reason or "Инвентаризация"
    # Дата пересчёта (G3-N3): недостача и излишек ложатся в месяц, когда
    # считали, а не когда внесли. Замок периода проверяет вьюха.
    moment = _moment(day)
    if day:
        reason = f"{reason} (пересчёт на {day:%d.%m.%Y})"
    common = {"user": user, "reason": reason, "log_type": InventoryLog.Type.ADJUSTMENT, "happened_at": moment}
    if delta > 0 and (material.is_roll_material or material.rolls.exists()):
        # Излишек — со стоимостью по партии, куда лёг (F5/PNL-04), и в партию
        # посвежее: «ошибся — поправил» возвращает туда, откуда ушло. У штучного
        # смотрим на любую партию, не только непустую: недостача до нуля её и
        # опустошила (прод 03.11).
        restore_area(material, delta, newest_first=True, **common)
    elif delta < 0 and material.is_roll_material:
        # Остаток хранится дважды — числом и площадями партий: двигать только
        # число нельзя, врать начнёт себестоимость проданного.
        consume_area(material, -delta, **common)
    elif delta < 0 and has_lots(material):
        take_out(material, -delta, **common)
    else:
        apply_stock_change(
            # Инвентаризация ПРИРАВНИВАЕТ остаток к пересчитанному: защита от
            # ухода в минус здесь только мешала бы.
            material, delta, allow_negative=True,
            # Недостача — это ДЕНЬГИ: у штучного без партий цена одна, из
            # карточки. Излишек — по той же цене, ОПиУ гасит им недостачу.
            cost=(abs(delta) * (material.purchase_price or Decimal("0"))).quantize(CENT),
            **common,
        )
    return delta


@transaction.atomic
def count_roll(roll, counted, *, expected=None, reason_code="", note="", user=None, approved=False) -> RollStocktake:
    """Остаток рулона = намеренному рулеткой, с актом промера."""
    roll = Roll.objects.select_for_update().select_related("material").get(pk=roll.pk)
    now = roll.metres_remaining or Decimal("0")
    name = f"{roll.material.name}, рулон {roll.code or f'№{roll.pk}'}"
    delta = _delta(now, Decimal(counted), expected, name=name, unit="м", approved=approved)
    if not reason_code:
        reason_code, note = RollStocktake.Reason.OTHER, note or "пересчёт склада"
    return stocktake_roll(roll, now + delta, reason_code=reason_code, note=note, user=user)


@transaction.atomic
def count_all(rows, *, reason="", reason_code="", day=None, user=None, approved=False) -> list[str]:
    """Пересчёт списком, всё или ничего. → что изменилось, строками для журнала."""
    changed = []
    label = str(RollStocktake.Reason(reason_code).label) if reason_code else ""
    text = ": ".join(x for x in (label, reason) if x)           # у рулона причина — полем акта
    for row in rows:
        if row.get("roll") is not None:
            act = count_roll(row["roll"], row["counted_metres"], expected=row.get("expected"),
                             reason_code=reason_code, note=reason, user=user, approved=approved)
            if act.difference:
                changed.append(f"{act.roll.material.name}, рулон {act.roll.code or f'№{act.roll_id}'}: "
                               f"{_n(act.expected_metres)} → {_n(act.counted_metres)} м")
            else:
                act.delete()            # сошлось — акт ни о чём
            continue
        material = row["material"]
        delta = count_material(material, row["counted_quantity"], expected=row.get("expected"),
                               reason=text, day=day, user=user, approved=approved)
        if delta:
            unit = "кв.м" if material.is_roll_material else material.get_unit_display()
            changed.append(f"{material.name}: {'+' if delta > 0 else ''}{_n(delta)} {unit}")
    return changed
