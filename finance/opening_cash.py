"""Остаток денег на начало периода: вписать руками или перенести (D-245).

Правило одно: остаток на начало = остаток на конец предыдущего дня. Отчёт
каждого следующего периода берёт его сам. Руками остаток вписывают там, где
переносить неоткуда (первый период учёта), или когда перенесённое неверно.

Вписанное число не хранится отдельно от кассовой книги — иначе ОДДС и Баланс
разошлись бы. Разница «вписали − лежало» становится записью «Ввод начального
остатка» последним днём перед периодом: она не движение денег и не прибыль, но
с неё считаются и этот период, и все следующие, и строка «Деньги» в Балансе.
"""
from __future__ import annotations

from datetime import timedelta
from decimal import Decimal

from django.db import transaction
from django.utils import timezone

from . import auditing
from .models import CashEntry
from .periods import closed_through, ensure_open

ZERO = Decimal("0")
LIMIT = Decimal("1000000000000")
LABELS = dict(CashEntry.Account.choices)


class OpeningRejected(Exception):
    """Остаток вписать нельзя. Текст уходит пользователю как есть."""


def _signed(entries) -> Decimal:
    return sum((e.signed_amount for e in entries), ZERO)


def _typed(account, day):
    """Остаток этого счёта, вписанный на день."""
    return CashEntry.objects.filter(account=account, article=CashEntry.Article.OPENING, happened_on=day)


def _inside(account, d_from, d_to):
    """Ввод остатка ВНУТРИ периода (первый пересчёт кассы пишет его первым днём
    движений): те же деньги, просто датой позже. Вписали остаток на начало —
    они входят в него, а не прибавляются второй раз."""
    return CashEntry.objects.filter(
        account=account, article=CashEntry.Article.OPENING, happened_on__gte=d_from, happened_on__lte=d_to)


def opening_info(d_from, d_to) -> dict:
    """Что показать рядом с «Остаток на начало»: по счетам, откуда взялось."""
    day = d_from - timedelta(days=1)
    limit = closed_through()
    rows = []
    for account in CashEntry.Account.values:
        amount = CashEntry.balance(account, upto=day)
        typed = list(_typed(account, day))
        rows.append({
            "account": account, "label": str(LABELS[account]), "amount": amount,
            "typed": bool(typed), "carried": amount - _signed(typed),
            "inside": _signed(_inside(account, d_from, d_to)),
        })
    return {
        "as_of": day, "accounts": rows, "typed": any(r["typed"] for r in rows),
        # Движения раньше периода есть — остаток переходит с прошлого отчёта.
        "has_history": CashEntry.objects.filter(happened_on__lte=day).exclude(
            article=CashEntry.Article.OPENING, happened_on=day).exists(),
        "closed": bool(limit and day <= limit), "future": day > timezone.localdate(),
    }


def _amount(raw) -> Decimal:
    try:
        value = Decimal(str(raw).strip().replace(" ", "").replace(",", "."))
    except ArithmeticError:
        raise OpeningRejected("Остаток должен быть числом.")
    if not value.is_finite() or value < 0:
        raise OpeningRejected("Остаток не может быть меньше нуля.")
    if value >= LIMIT:
        raise OpeningRejected("Слишком большая сумма — проверьте число.")
    return value.quantize(Decimal("0.01"))


@transaction.atomic
def set_opening(d_from, d_to, amounts: dict, *, user=None) -> dict:
    """`amounts` — {счёт: сколько было | None}; None — снять вписанное и снова
    переносить остаток с прошлого периода. Счетов, которых нет в словаре, не
    трогаем."""
    unknown = set(amounts) - set(CashEntry.Account.values)
    if unknown or not amounts:
        raise OpeningRejected("Укажите остаток по кассе или банку.")
    day = d_from - timedelta(days=1)
    if day > timezone.localdate():
        raise OpeningRejected("Этот период ещё не начался.")
    ensure_open(day, "Вписать остаток на начало этого периода")
    for account, raw in amounts.items():
        before = CashEntry.balance(account, upto=day)
        typed = list(_typed(account, day).select_for_update())
        base = before - _signed(typed)
        if raw is None:
            target, replaced = base, []
        else:
            target = _amount(raw)
            replaced = list(_inside(account, d_from, d_to).select_for_update())
            for entry in replaced:
                ensure_open(entry.happened_on, "Перенести ввод остатка")
        diff = target - base
        if target == before and not replaced and (raw is not None or not typed):
            continue
        for entry in [*typed, *replaced]:
            entry.delete()
        if diff:
            CashEntry.objects.create(
                account=account, article=CashEntry.Article.OPENING, amount=abs(diff), happened_on=day,
                kind=CashEntry.Kind.IN if diff > 0 else CashEntry.Kind.OUT,
                note=f"Остаток на начало {d_from:%d.%m.%Y}: {auditing.fmt(target)}", created_by=user, is_auto=False,
            )
        what = "перенос с прошлого периода" if raw is None else f"вписано {auditing.fmt(target)} сом"
        moved = f"; ввод остатка на {auditing.fmt(_signed(replaced))} сом внутри периода заменён" if replaced else ""
        auditing.record(
            user, f"Остаток на начало {d_from:%d.%m.%Y} ({str(LABELS[account]).lower()}): "
                  f"было {auditing.fmt(before)}, {what}{moved}", "cash")
    return opening_info(d_from, d_to)
