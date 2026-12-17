"""Чьи деньги в приходе (Финансы v3, Ф-2): запись долей накладной.

Вводят СУММЫ, процент считается: сколько вложил / сколько вложили все. Сумма
долей накладной равна её стоимости вместе с карго — остаток, который никому не
приписан, вложил собственник, и система дописывает его сама.
"""
from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal

from django.db import transaction
from django.utils import timezone

from .models import Supply, SupplyStake
from .supplies import SupplyError

ZERO = Decimal("0")
CENT = Decimal("0.01")


def _amount(raw) -> Decimal:
    try:
        value = Decimal(str(raw))
    except ArithmeticError:
        raise SupplyError("Некорректная сумма доли.")
    if not value.is_finite() or value < 0:
        raise SupplyError("Сумма доли не может быть отрицательной.")
    return value.quantize(CENT, rounding=ROUND_HALF_UP)


def supply_cost(supply: Supply) -> Decimal:
    """Накладная вместе с карго — то, что вложили участники."""
    return supply.total_cost + sum((c.cargo_amount for c in supply.cargos.all()), ZERO)


def line_cost(line) -> Decimal:
    return line.cost + (line.roll.cargo_cost if line.roll_id else ZERO)


@transaction.atomic
def set_stakes(supply: Supply, items, *, user=None) -> list[SupplyStake]:
    """Записать доли накладной целиком: прежние заменяются.

    items: [{participant, amount, line?, deposit_account?}]. `line` — id строки
    накладной или её номер с нуля (`line_index`) при создании. `deposit_account`
    — деньги инвестора пришли сейчас: пишется взнос в кассу."""
    from finance import auditing
    from finance.models import CashEntry, Participant
    from finance.periods import ensure_open

    supply = Supply.objects.select_for_update().get(pk=supply.pk)
    if supply.is_cargo or supply.is_opening:
        raise SupplyError("Доли указывают у накладной с купленным товаром.")
    lines = list(supply.lines.select_related("roll").order_by("id"))
    by_id = {ln.pk: ln for ln in lines}
    owner = Participant.owner()
    people = {p.pk: p for p in Participant.objects.all()}

    scopes: dict = {}           # строка или None → {участник: сумма}
    deposits = []
    for item in items or []:
        try:
            person = people[int(item.get("participant"))]
        except (KeyError, TypeError, ValueError):
            raise SupplyError("Выберите участника из списка.")
        line = None
        if item.get("line") not in (None, ""):
            line = by_id.get(int(item["line"]))
        elif item.get("line_index") not in (None, ""):
            index = int(item["line_index"])
            line = lines[index] if 0 <= index < len(lines) else None
        if line is None and (item.get("line") not in (None, "") or item.get("line_index") not in (None, "")):
            raise SupplyError("Доля указана для строки не из этой накладной.")
        if line is not None and not line.roll_id:
            raise SupplyError("У строки «по количеству» нет партии — доли ведём по накладной целиком.")
        amount = _amount(item.get("amount"))
        mine = scopes.setdefault(line, {})
        if person.pk in mine:
            raise SupplyError(f"Участник «{person.name}» указан дважды.")
        mine[person.pk] = amount
        account = item.get("deposit_account") or ""
        if account and amount > 0 and not person.is_owner:
            if account not in ("CASH", "BANK"):
                raise SupplyError("Взнос участника: укажите кассу или банк.")
            deposits.append((person, amount, account))

    own_cost = sum((line_cost(ln) for ln in scopes if ln is not None), ZERO)
    rows = []
    for line, mine in scopes.items():
        whole = line_cost(line) if line is not None else supply_cost(supply) - own_cost
        what = f"строке «{line.material.name}»" if line is not None else "накладной"
        invested = sum((v for pid, v in mine.items() if pid != owner.pk), ZERO)
        if whole <= 0:
            raise SupplyError(f"По {what} нечего делить: её стоимость ноль.")
        if invested > whole + CENT:
            raise SupplyError(f"По {what} вложено {invested} сом, а стоит она {whole} — проверьте суммы.")
        fixed = sum((
            people[pid].profit_percent or ZERO for pid, v in mine.items() if v > 0 and pid != owner.pk), ZERO)
        if fixed > 100:
            raise SupplyError("Доли участников в прибыли по их правилам в сумме больше 100 %.")
        for pid, amount in mine.items():
            if pid != owner.pk and amount > 0:
                rows.append(SupplyStake(supply=supply, line=line, participant_id=pid, amount=amount))
        # Остальное — собственника; строка «весь собственник» тоже хранится:
        # она отменяет для себя доли накладной.
        rest = max(whole - invested, ZERO)
        if rest > 0:
            rows.append(SupplyStake(supply=supply, line=line, participant=owner, amount=rest))
    if rows and all(r.participant_id == owner.pk for r in rows):
        rows = []               # всё куплено на свои — долей нет

    before = describe(supply)
    supply.stakes.all().delete()
    SupplyStake.objects.bulk_create(rows)
    if not supply.funds_known:
        supply.funds_known = True
        supply.save(update_fields=["funds_known"])
    label = supply.number or f"#{supply.pk}"
    for person, amount, account in deposits:
        day = min(supply.received_on, timezone.localdate())
        ensure_open(day, "Записать взнос участника этой датой")
        CashEntry.objects.create(
            account=account, kind=CashEntry.Kind.IN, article=CashEntry.Article.INVESTOR_IN, amount=amount,
            happened_on=day, participant=person, note=f"Взнос на накладную {label}", created_by=user,
        )
    after = describe(Supply.objects.get(pk=supply.pk))
    if before != after or deposits:
        auditing.record(user, f"Доли в накладной {label}: {before or 'всё собственник'} → {after or 'всё собственник'}"
                        + "".join(f"; взнос {p.name} {a} сом ({acc})" for p, a, acc in deposits), "stock")
    return rows


def describe(supply) -> str:
    return ", ".join(
        (f"{s.line.material.name}: " if s.line_id else "") + f"{s.participant.name} {s.amount}"
        for s in supply.stakes.select_related("participant", "line__material")
    )


def stakes_payload(supply) -> list[dict]:
    """Доли накладной с процентами — для карточки."""
    whole: dict = {}
    for s in supply.stakes.all():
        whole[s.line_id] = whole.get(s.line_id, ZERO) + s.amount
    return [
        {"id": s.pk, "line": s.line_id, "participant": s.participant_id, "name": s.participant.name,
         "is_owner": s.participant.is_owner, "amount": s.amount,
         "percent": (s.amount * 100 / whole[s.line_id]).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)}
        for s in supply.stakes.all()
    ]
