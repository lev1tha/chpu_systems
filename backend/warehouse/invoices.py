"""Счёт на оплату: заказали и (может быть) заплатили, товара ещё нет (D-220).

Счёт НЕ двигает склад и не создаёт долга: долг появляется с товаром. Оплата
по счёту — аванс поставщику (`SupplierPayment` без накладной), поэтому касса,
ОДДС и Баланс («Авансы поставщикам») считают её теми же формулами, что и
раньше. «Принять на склад» проводит обычный приход и зачитывает в него авансы
этого счёта.
"""
from __future__ import annotations

from decimal import Decimal

from django.db import transaction
from django.utils import timezone

from .models import PurchaseInvoice, SupplierPayment, Supply
from .supplies import SupplyError, post_supply

ZERO = Decimal("0")


def read_body(data, *, day=None) -> dict:
    """Тело прихода → проверенные данные (тем же сериализатором, что и приход)."""
    from .serializers import SupplySerializer

    body = {k: v for k, v in dict(data or {}).items() if k not in ("paid_amount", "paid_account", "is_opening")}
    body["received_on"] = (day or timezone.localdate()).isoformat()
    ser = SupplySerializer(data=body)
    ser.is_valid(raise_exception=True)
    out = dict(ser.validated_data)
    if not out.get("supplier"):
        raise SupplyError("Заявка пишется поставщику — выберите его.")
    if not out.get("lines"):
        raise SupplyError("В заявке нет ни одной строки.")
    return out


def totals(valid) -> tuple[Decimal, Decimal | None]:
    som = sum((Decimal(str(ln.get("cost") or 0)) for ln in valid["lines"]), ZERO)
    if (valid.get("currency") or "KGS") == "KGS":
        return som, None
    return som, sum((Decimal(str(ln.get("cost_fc") or 0)) for ln in valid["lines"]), ZERO)


@transaction.atomic
def save_invoice(data, *, user, invoice=None) -> PurchaseInvoice:
    body, form = data.get("body") or {}, data.get("form") or {}
    if not isinstance(body, dict) or not isinstance(form, dict):
        raise SupplyError("Некорректные данные заявки.")
    valid = read_body(body)
    som, fc = totals(valid)
    if som <= 0:
        raise SupplyError("Сумма заявки должна быть больше нуля.")
    if invoice is None:
        invoice = PurchaseInvoice(created_by=user)
    else:
        invoice = PurchaseInvoice.objects.select_for_update().get(pk=invoice.pk)
        if invoice.supply_id:
            raise SupplyError("Товар по этой заявке уже на складе — правьте приход.")
        if invoice.payments.exists() and invoice.supplier_id != valid["supplier"].pk:
            raise SupplyError("Заявку уже оплачивали — поставщика менять нельзя.")
        if som < invoice.paid:
            raise SupplyError(f"По заявке уже заплачено {invoice.paid} — сумма не может быть меньше.")
    invoice.number = str(valid.get("number") or "")[:60]
    invoice.supplier = valid["supplier"]
    invoice.issued_on = data.get("issued_on") or invoice.issued_on or timezone.localdate()
    invoice.currency = valid.get("currency") or "KGS"
    invoice.rate = valid.get("rate") or Decimal("1")
    invoice.total, invoice.total_fc = som, fc
    invoice.note = str(valid.get("note") or "")[:255]
    invoice.body, invoice.form = body, form
    invoice.full_clean(exclude=["body", "form", "created_by", "supply"])
    invoice.save()
    return invoice


@transaction.atomic
def pay_invoice(invoice, *, amount=None, account, paid_on=None, note="", user=None) -> SupplierPayment:
    """Оплатить счёт (пусто — весь остаток). Товара ещё нет — это аванс."""
    from .supplier_ledger import _dec, record_payment

    invoice = PurchaseInvoice.objects.select_for_update().select_related("supplier").get(pk=invoice.pk)
    if invoice.supply_id:
        raise SupplyError("Товар уже принят — оплатите сам приход.")
    value = _dec(amount)
    value = invoice.left if value is None else value
    if value > invoice.left:
        raise SupplyError(f"По заявке осталось {invoice.left} — больше заплатить нельзя.")
    payment = record_payment(
        supplier=invoice.supplier, amount=value, account=account, paid_on=paid_on,
        note=(f"Заявка {invoice.label}. {note}").strip(". ")[:255], user=user,
    )
    payment.invoice = invoice
    payment.save(update_fields=["invoice"])
    return payment


@transaction.atomic
def settle_invoice(invoice_id, supply: Supply, *, user=None) -> PurchaseInvoice:
    """Связать счёт с проведённым приходом и зачесть в него оплату счёта."""
    from .supplier_ledger import advance_remaining, apply_advance

    invoice = PurchaseInvoice.objects.select_for_update().filter(pk=invoice_id).first()
    if invoice is None:
        raise SupplyError("Такой заявки нет.")
    if invoice.supply_id:
        raise SupplyError(f"Товар по заявке {invoice.label} уже принят.")
    if invoice.supplier_id != supply.supplier_id:
        raise SupplyError("Поставщик прихода и заявки должен быть один.")
    for advance in invoice.payments.filter(kind=SupplierPayment.Kind.PAYMENT, supply__isnull=True).order_by("paid_on", "pk"):
        part = min(advance_remaining(advance), Supply.objects.get(pk=supply.pk).debt)
        if part > 0:
            apply_advance(advance, supply, part, paid_on=max(supply.received_on, advance.paid_on), user=user)
    if not supply.number:
        # Бумажного номера нет — приход узнают по счёту.
        supply.number = f"заявка {invoice.label}"
        supply.save(update_fields=["number"])
    invoice.supply = supply
    invoice.save(update_fields=["supply"])
    return invoice


COUNTED = {"SHEET": "sheet_count", "ROLL": "length"}


def with_counts(body: dict, counts) -> dict:
    """Заявка с тем количеством, которое привезли на деле (D-249).

    `counts` — по числу на строку заявки: листы, метры или единицы материала. Цена
    единицы — как в заявке, сумма идёт за количеством; строка с нулём не приехала.
    Доли из заявки при другом количестве не переносим: суммы в них уже не те."""
    lines = body.get("lines") or []
    if not isinstance(counts, list) or len(counts) != len(lines):
        raise SupplyError("Заявку изменили — откройте её заново.")
    out, changed = [], False
    for line, raw in zip(lines, counts):
        key = COUNTED.get(line.get("form"), "quantity")
        try:
            got, asked = Decimal(str(raw)), Decimal(str(line.get(key) or 0))
        except ArithmeticError:
            raise SupplyError("Впишите, сколько привезли.")
        if not got.is_finite() or got < 0:
            raise SupplyError("Количество не может быть отрицательным.")
        if got == asked:
            out.append(line)
            continue
        changed = True
        if not got:
            continue
        new = {**line, key: str(got)}
        for money in ("cost", "cost_fc"):
            if line.get(money) not in (None, ""):
                new[money] = str((Decimal(str(line[money])) * got / asked).quantize(Decimal("0.01")))
        out.append(new)
    if not out:
        raise SupplyError("Ничего не приехало — принимать нечего.")
    return {**body, "lines": out, **({"stakes": []} if changed else {})}


@transaction.atomic
def receive_invoice(invoice, *, day=None, user=None, own_money=False, counts=None) -> Supply:
    """«Принять на склад» как в счёте или с тем количеством, что привезли."""
    from .stakes import set_stakes
    from .views import _post_cargo_from

    if counts is not None:
        invoice.body = with_counts(invoice.body, counts)        # сама заявка не меняется
    valid = read_body(invoice.body, day=day)
    lines = valid.pop("lines")
    supply = Supply.objects.create(
        **valid, created_by=user, funds_known=bool(invoice.body.get("stakes")) or bool(own_money))
    post_supply(supply, lines, user=user)
    if invoice.body.get("cargo"):
        _post_cargo_from(supply, invoice.body["cargo"], user, default_day=supply.received_on)
    if invoice.body.get("stakes"):
        set_stakes(supply, invoice.body["stakes"], user=user)
    settle_invoice(invoice.pk, supply, user=user)
    return supply


# --- «Счета поставщиков» в «Финансах» ----------------------------------------------


def _state(total, paid, left) -> str:
    return "PAID" if left <= 0 else "PART" if paid > 0 else "UNPAID"


def bills(d_from, d_to) -> dict:
    """Что оплачено и что нет: счета без товара и принятые приходы.

    Неоплаченное — всё, с любой датой: за него ещё платить. Оплаченное — за
    период, иначе список рос бы вечно."""
    rows = []
    for i in PurchaseInvoice.objects.filter(supply__isnull=True).select_related("supplier").prefetch_related("payments"):
        if i.left <= 0 and not d_from <= i.issued_on <= d_to:
            continue
        rows.append({
            "kind": "INVOICE", "id": i.pk, "label": i.label, "supplier": i.supplier.name, "date": i.issued_on,
            "total": i.total, "paid": i.paid, "left": i.left, "state": _state(i.total, i.paid, i.left),
            "goods": "WAITING", "currency": "KGS", "debt_foreign": None, "rate": None,
        })
    supplies = Supply.objects.filter(is_opening=False).select_related("supplier", "cargo_for").prefetch_related(
        "lines", "payments", "returns")
    for s in supplies:
        debt, paid = s.debt, s.paid_total
        if debt <= 0 and (not d_from <= s.received_on <= d_to or not paid):
            continue
        host = s.cargo_for or s
        rows.append({
            "kind": "CARGO" if s.is_cargo else "SUPPLY", "id": s.pk,
            "label": host.number or f"#{host.pk}", "supplier": s.supplier.name if s.supplier_id else "",
            "date": s.received_on, "total": s.total_cost, "paid": paid, "left": max(debt, ZERO),
            "state": _state(s.total_cost, paid, debt), "goods": "RECEIVED",
            "currency": s.currency, "debt_foreign": s.debt_foreign, "rate": s.rate,
        })
    # Счета без товара — первыми: за них платят сейчас; дальше свежие сверху.
    rows.sort(key=lambda r: (r["kind"] == "INVOICE", r["date"], r["id"]), reverse=True)
    return {"rows": rows, "left_total": sum((r["left"] for r in rows), ZERO)}
