"""Чистый старт финансовой части на дату.

Обнуляет операционную и финансовую историю (продажи, кассу, расходы, ведомости,
закупки, долги, движения склада, согласия, при желании — полку обрезков и аудит),
сохраняет все справочники и переносит текущие физические остатки склада в одну
накладную начальных остатков ``Supply(is_opening=True)`` с сохранением
FIFO-партий, их себестоимости (с учётом карго) и размещений по площадкам.

Перед коммитом внутри той же транзакции проверяются инварианты всех 4 отчётов
(ОПиУ, ОДДС, Сверка, Баланс): при любом расхождении транзакция откатывается.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from decimal import Decimal

from django.db import transaction
from django.utils import timezone

from accounts.models import Employee, User
from approvals.models import ApprovalRequest, ApprovalVote
from audit.models import AuditLog
from clients.models import (
    BalanceOffset,
    Client,
    ClientAdvance,
    ClientPrice,
    OpeningBalance,
    OpeningDebtPayment,
    ReferralBonus,
    ReferralChangeRequest,
)
from sales.models import (
    IdempotencyRecord,
    Payment,
    PaymentOrder,
    Quote,
    Receipt,
    ReturnedItemLot,
    TransactionItem,
    TransactionItemLot,
)
from services.models import PrintingService, RateMatrixEntry, ServiceRecipe, ThicknessCoefficient
from warehouse.models import (
    CargoAdjustment,
    CargoShare,
    InventoryLog,
    InventoryLogLot,
    Leftover,
    LotPlacement,
    Material,
    MaterialPriceTier,
    MaterialMonthOpening,
    MaterialType,
    ProductionSite,
    PurchaseInvoice,
    Roll,
    RollStocktake,
    StockSnapshot,
    StockSnapshotLine,
    StockTransfer,
    Supplier,
    SupplierOpeningDebt,
    SupplierPayment,
    SupplierReturn,
    SupplierReturnLine,
    Supply,
    SupplyLine,
    SupplyStake,
    stock_value_total,
)
from warehouse.rolls import receive_lot
from warehouse.snapshots import _rows as snapshot_rows_for

from .models import (
    CashEntry,
    ExpenseEntry,
    ExpenseKind,
    FinanceSettings,
    Participant,
    PayScheme,
    PayrollAccrual,
    PayrollAdjustment,
    PayrollPayment,
    PeriodLock,
    RecurringExpense,
    TaxRate,
)
from .periods import month_start
from .reports import balance, bridge, cashflow, pnl

ZERO = Decimal("0")
CENT = Decimal("0.01")


@dataclass
class _CapturedLot:
    material: Material
    area: Decimal
    value: Decimal
    old_form: str | None
    old_width: Decimal | None
    old_height: Decimal | None
    old_code: str
    old_production: ProductionSite | None
    old_site: ProductionSite | None
    placements: list[tuple[int, Decimal]]


def _q2(value: Decimal) -> Decimal:
    return Decimal(value).quantize(CENT)


def _count_tables(*, keep_leftovers: bool, keep_audit: bool) -> dict[str, int]:
    counts = {
        "approval_votes": ApprovalVote.objects.count(),
        "approval_requests": ApprovalRequest.objects.count(),
        "returned_item_lots": ReturnedItemLot.objects.count(),
        "transaction_item_lots": TransactionItemLot.objects.count(),
        "payment_orders": PaymentOrder.objects.count(),
        "payments": Payment.objects.count(),
        "idempotency_records": IdempotencyRecord.objects.count(),
        "quotes": Quote.objects.count(),
        "transaction_items": TransactionItem.objects.count(),
        "receipts": Receipt.objects.count(),
        "referral_bonuses": ReferralBonus.objects.count(),
        "referral_change_requests": ReferralChangeRequest.objects.count(),
        "balance_offsets": BalanceOffset.objects.count(),
        "opening_debt_payments": OpeningDebtPayment.objects.count(),
        "opening_balances": OpeningBalance.objects.count(),
        "client_advances": ClientAdvance.objects.count(),
        "payroll_payments": PayrollPayment.objects.count(),
        "payroll_accruals": PayrollAccrual.objects.count(),
        "payroll_adjustments": PayrollAdjustment.objects.count(),
        "stock_snapshot_lines": StockSnapshotLine.objects.count(),
        "stock_snapshots": StockSnapshot.objects.count(),
        "cargo_adjustments": CargoAdjustment.objects.count(),
        "cargo_shares": CargoShare.objects.count(),
        "supply_stakes": SupplyStake.objects.count(),
        "supplier_return_lines": SupplierReturnLine.objects.count(),
        "supplier_returns": SupplierReturn.objects.count(),
        "supplier_payments": SupplierPayment.objects.count(),
        "purchase_invoices": PurchaseInvoice.objects.count(),
        "stock_transfers": StockTransfer.objects.count(),
        "lot_placements": LotPlacement.objects.count(),
        "roll_stocktakes": RollStocktake.objects.count(),
        "inventory_log_lots": InventoryLogLot.objects.count(),
        "inventory_logs": InventoryLog.objects.count(),
        "supply_lines": SupplyLine.objects.count(),
        "supplies": Supply.objects.count(),
        "rolls": Roll.objects.count(),
        "supplier_opening_debts": SupplierOpeningDebt.objects.count(),
        "material_month_openings": MaterialMonthOpening.objects.count(),
        "cash_entries": CashEntry.objects.count(),
        "expense_entries": ExpenseEntry.objects.count(),
    }
    if not keep_leftovers:
        counts["leftovers"] = Leftover.objects.count()
    if not keep_audit:
        counts["audit_logs"] = AuditLog.objects.count()
    return counts


def _count_preserved() -> dict[str, int]:
    return {
        "users": User.objects.count(),
        "employees": Employee.objects.count(),
        "pay_schemes": PayScheme.objects.count(),
        "material_types": MaterialType.objects.count(),
        "production_sites": ProductionSite.objects.count(),
        "materials": Material.objects.count(),
        "material_price_tiers": MaterialPriceTier.objects.count(),
        "services": PrintingService.objects.count(),
        "service_recipes": ServiceRecipe.objects.count(),
        "rate_matrix_entries": RateMatrixEntry.objects.count(),
        "thickness_coefficients": ThicknessCoefficient.objects.count(),
        "clients": Client.objects.count(),
        "client_prices": ClientPrice.objects.count(),
        "suppliers": Supplier.objects.count(),
        "expense_kinds": ExpenseKind.objects.count(),
        "participants": Participant.objects.count(),
        "tax_rates": TaxRate.objects.count(),
        "recurring_expenses": RecurringExpense.objects.count(),
    }


def _lot_params(captured: _CapturedLot) -> tuple[str, str, dict]:
    """Вернуть (roll_form, supply_line_form, kwargs с размерами)."""
    material = captured.material
    area = captured.area

    if captured.old_form is not None:
        if captured.old_form == Roll.Form.ROLL:
            width = captured.old_width or material.roll_width
            if width and width > 0:
                length = (area / width).quantize(CENT)
                return Roll.Form.ROLL, SupplyLine.Form.ROLL, {
                    "width": width,
                    "height": None,
                    "length": length,
                    "sheet_count": None,
                }
            # Ширина утеряна — не передаём ROLL в receive_lot (нужен metres_initial).
            return Roll.Form.SHEET, SupplyLine.Form.SHEET, {
                "width": None,
                "height": None,
                "length": None,
                "sheet_count": None,
            }
        if captured.old_form == Roll.Form.SHEET:
            width = captured.old_width
            height = captured.old_height
            sheet_count = (
                (area / (width * height)).quantize(CENT)
                if width and height and width * height > 0
                else None
            )
            return Roll.Form.SHEET, SupplyLine.Form.SHEET, {
                "width": width,
                "height": height,
                "length": None,
                "sheet_count": sheet_count,
            }
        return Roll.Form.PIECE, SupplyLine.Form.QTY, {
            "width": None,
            "height": None,
            "length": None,
            "sheet_count": area.quantize(CENT),
        }

    # Непартийный хвост (old_roll is None).
    if material.sells_by_metre and material.roll_width and material.roll_width > 0:
        width = material.roll_width
        length = (area / width).quantize(CENT)
        return Roll.Form.ROLL, SupplyLine.Form.ROLL, {
            "width": width,
            "height": None,
            "length": length,
            "sheet_count": None,
        }
    if not material.is_roll_material:
        return Roll.Form.PIECE, SupplyLine.Form.QTY, {
            "width": None,
            "height": None,
            "length": None,
            "sheet_count": area.quantize(CENT),
        }
    width = material.sheet_width
    height = material.sheet_height
    sheet_count = (
        (area / (width * height)).quantize(CENT)
        if width and height and width * height > 0
        else None
    )
    return Roll.Form.SHEET, SupplyLine.Form.SHEET, {
        "width": width,
        "height": height,
        "length": None,
        "sheet_count": sheet_count,
    }


def _verify_invariants(as_of: date, opening_value: Decimal) -> dict:
    p = pnl.pnl(as_of, as_of)
    cf = cashflow.cash_flow(as_of, as_of)
    br = bridge.bridge(as_of, as_of)
    bal = balance.balance(as_of)
    sv = _q2(stock_value_total(as_of))

    checks = {
        "pnl_revenue": p["revenue"],
        "pnl_cogs_total": p["cogs_total"],
        "pnl_net_profit": p["net_profit"],
        "cashflow_opening": cf["opening"],
        "cashflow_net_flow": cf["net_flow"],
        "cashflow_outside": cf["outside"],
        "cashflow_closing": cf["closing"],
        "bridge_unexplained": br["unexplained"],
        "bridge_net_cash_flow": br["net_cash_flow"],
        "balance_assets_total": bal["assets_total"],
        "balance_liabilities_total": bal["liabilities_total"],
        "balance_equity_total": bal["equity_total"],
        "balance_gap": bal["gap"],
        "balance_balanced": bal["balanced"],
        "stock_value": sv,
    }

    errors = []
    for key in (
        "pnl_revenue",
        "pnl_cogs_total",
        "pnl_net_profit",
        "cashflow_opening",
        "cashflow_net_flow",
        "cashflow_outside",
        "cashflow_closing",
        "bridge_unexplained",
        "bridge_net_cash_flow",
        "balance_liabilities_total",
        "balance_gap",
    ):
        if checks[key] != ZERO:
            errors.append(f"{key} = {checks[key]} (ожидался 0)")
    if not checks["balance_balanced"]:
        errors.append("balance_balanced = False (ожидался True)")
    if checks["balance_assets_total"] != opening_value:
        errors.append(f"balance_assets_total = {checks['balance_assets_total']} != {opening_value}")
    if checks["balance_equity_total"] != opening_value:
        errors.append(f"balance_equity_total = {checks['balance_equity_total']} != {opening_value}")
    if checks["stock_value"] != opening_value:
        errors.append(f"stock_value = {checks['stock_value']} != {opening_value}")

    if errors:
        raise RuntimeError(
            "Проверка инвариантов после сброса не прошла — транзакция отменена: "
            + "; ".join(errors)
        )
    return checks


def _capture_stock(today: date):
    rows = snapshot_rows_for(today)
    roll_ids = [
        roll.pk
        for row in rows
        for roll, _area, _value in row["lines"]
        if roll is not None
    ]
    placements_by_roll: dict[int, list[tuple[int, Decimal]]] = defaultdict(list)
    if roll_ids:
        for roll_id, site_id, area in LotPlacement.objects.filter(roll_id__in=roll_ids).order_by("id").values_list(
            "roll_id", "site_id", "area"
        ):
            if area and area > 0:
                placements_by_roll[roll_id].append((site_id, area))

    captured: list[_CapturedLot] = []
    old_prices: dict[int, Decimal] = {}
    opening_value = ZERO
    for row in rows:
        material = row["material"]
        old_prices[material.pk] = material.purchase_price or ZERO
        opening_value += row["value"]
        for old_roll, area, value in row["lines"]:
            if old_roll is not None:
                captured.append(
                    _CapturedLot(
                        material=material,
                        area=area,
                        value=value,
                        old_form=old_roll.form,
                        old_width=old_roll.width,
                        old_height=old_roll.height,
                        old_code=old_roll.code or "",
                        old_production=old_roll.production,
                        old_site=old_roll.site,
                        placements=placements_by_roll.get(old_roll.pk, []),
                    )
                )
            else:
                captured.append(
                    _CapturedLot(
                        material=material,
                        area=area,
                        value=value,
                        old_form=None,
                        old_width=None,
                        old_height=None,
                        old_code="",
                        old_production=material.production,
                        old_site=None,
                        placements=[],
                    )
                )

    negative_materials = list(
        Material.objects.filter(quantity__lt=0).order_by("name").values("id", "name", "quantity", "unit")
    )
    return captured, old_prices, _q2(opening_value), len(rows), negative_materials


def _restore_placements(new_roll: Roll, placements: list[tuple[int, Decimal]], lot_area: Decimal) -> None:
    if not placements or lot_area <= 0:
        return
    total_placed = sum((area for _site_id, area in placements), ZERO)
    if total_placed <= 0:
        return
    rows = []
    if total_placed <= lot_area:
        for site_id, area in placements:
            qty = area.quantize(Decimal("0.0001"))
            if qty > 0:
                rows.append(LotPlacement(roll=new_roll, site_id=site_id, area=qty))
    else:
        left = lot_area
        for idx, (site_id, area) in enumerate(placements):
            if left <= 0:
                break
            if idx == len(placements) - 1:
                qty = left
            else:
                qty = min((area * lot_area / total_placed).quantize(Decimal("0.0001")), left)
            if qty > 0:
                rows.append(LotPlacement(roll=new_roll, site_id=site_id, area=qty))
                left -= qty
    if rows:
        LotPlacement.objects.bulk_create(rows)


def _delete_operational_history(*, keep_leftovers: bool, keep_audit: bool) -> None:
    # 1. Согласия инвестора.
    ApprovalVote.objects.all().delete()
    ApprovalRequest.objects.all().delete()

    # 2. Продажи.
    ReturnedItemLot.objects.all().delete()
    TransactionItemLot.objects.all().delete()
    PaymentOrder.objects.all().delete()
    Payment.objects.all().delete()
    IdempotencyRecord.objects.all().delete()
    Quote.objects.all().delete()
    TransactionItem.objects.all().delete()
    Receipt.objects.all().delete()

    # 3. Клиенты (долги, авансы, реферальные бонусы).
    ReferralBonus.objects.all().delete()
    ReferralChangeRequest.objects.all().delete()
    BalanceOffset.objects.all().delete()
    OpeningDebtPayment.objects.all().delete()
    OpeningBalance.objects.all().delete()
    ClientAdvance.objects.all().delete()

    # 4. Ведомость зарплат.
    PayrollPayment.objects.all().delete()
    PayrollAccrual.objects.all().delete()
    PayrollAdjustment.objects.all().delete()

    # 5. Склад и закупки (с соблюдением PROTECT).
    StockSnapshotLine.objects.all().delete()
    StockSnapshot.objects.all().delete()
    CargoAdjustment.objects.all().delete()
    CargoShare.objects.all().delete()
    SupplyStake.objects.all().delete()
    SupplierReturnLine.objects.all().delete()
    SupplierReturn.objects.all().delete()
    SupplierPayment.objects.filter(source__isnull=False).delete()
    SupplierPayment.objects.all().delete()
    PurchaseInvoice.objects.all().delete()
    StockTransfer.objects.all().delete()
    LotPlacement.objects.all().delete()
    RollStocktake.objects.all().delete()
    InventoryLogLot.objects.all().delete()
    InventoryLog.objects.all().delete()
    SupplyLine.objects.all().delete()
    Supply.objects.filter(cargo_for__isnull=False).delete()
    Supply.objects.all().delete()
    Roll.objects.all().delete()
    SupplierOpeningDebt.objects.all().delete()
    MaterialMonthOpening.objects.all().delete()
    if not keep_leftovers:
        Leftover.objects.all().delete()

    # 6. Касса и расходы (сначала платежи по активам, затем сами активы/расходы).
    CashEntry.objects.all().delete()
    ExpenseEntry.objects.filter(asset__isnull=False).delete()
    ExpenseEntry.objects.all().delete()

    # 7. Аудит.
    if not keep_audit:
        AuditLog.objects.all().delete()


def reset_to_opening(
    *,
    as_of: date | None = None,
    dry_run: bool = False,
    keep_leftovers: bool = False,
    keep_audit: bool = False,
    user=None,
) -> dict:
    """Обнулить историю и перенести текущие остатки склада в начальные на дату ``as_of``."""
    today = timezone.localdate()
    as_of = as_of or today
    if as_of > today:
        raise ValueError("Дата чистого старта не может быть в будущем.")

    captured, old_prices, opening_value, materials_count, negative_materials = _capture_stock(today)
    deleted_counts = _count_tables(keep_leftovers=keep_leftovers, keep_audit=keep_audit)
    preserved_counts = _count_preserved()

    result = {
        "as_of": as_of,
        "dry_run": dry_run,
        "keep_leftovers": keep_leftovers,
        "keep_audit": keep_audit,
        "opening_supply_number": f"СТАРТ-{as_of.isoformat()}" if captured else None,
        "opening_materials": materials_count,
        "opening_lots": len(captured),
        "opening_value": opening_value,
        "negative_materials": negative_materials,
        "deleted_counts": deleted_counts,
        "preserved_counts": preserved_counts,
        "recurring_shifted": 0,
        "recurring_deactivated": 0,
        "checks": None,
    }
    if dry_run:
        return result

    with transaction.atomic():
        _delete_operational_history(keep_leftovers=keep_leftovers, keep_audit=keep_audit)

        # Сброс замка периода.
        lock = PeriodLock.load()
        lock.closed_through = None
        lock.updated_by = user
        lock.save()

        # Сброс ручного начального остатка склада в настройках.
        fs = FinanceSettings.load()
        if fs.stock_start is not None:
            fs.stock_start = None
            fs.save(update_fields=["stock_start", "updated_at"])

        # Сдвиг активных повторяющихся трат на месяц чистого старта.
        start_month = month_start(as_of)
        shifted = 0
        deactivated = 0
        for rec in RecurringExpense.objects.filter(is_active=True):
            if rec.until_month and rec.until_month < start_month:
                rec.is_active = False
                rec.save(update_fields=["is_active"])
                deactivated += 1
            elif rec.start_month < start_month:
                rec.start_month = start_month
                rec.save(update_fields=["start_month"])
                shifted += 1
        result["recurring_shifted"] = shifted
        result["recurring_deactivated"] = deactivated

        # Обнуляем текущие количества материалов и переносим остатки накладной.
        Material.objects.all().update(quantity=ZERO)

        if captured:
            opening_supply = Supply.objects.create(
                number=f"СТАРТ-{as_of.isoformat()}",
                supplier=None,
                received_on=as_of,
                is_opening=True,
                funds_known=True,
                note=f"Начальные остатки при чистом старте финчасти на {as_of:%d.%m.%Y}",
                created_by=user,
            )
            base_ts = timezone.make_aware(datetime.combine(as_of, time(12, 0)))
            for idx, item in enumerate(captured):
                ts = base_ts + timedelta(seconds=idx)
                roll_form, line_form, dims = _lot_params(item)
                new_roll = receive_lot(
                    item.material,
                    form=roll_form,
                    purchase_cost=item.value,
                    width=dims["width"],
                    height=dims["height"],
                    length=dims["length"],
                    sheet_count=dims["sheet_count"],
                    area=item.area,
                    code=item.old_code,
                    user=user,
                    received_at=ts,
                    supply=opening_supply,
                    production=item.old_production,
                    site=item.old_site,
                )
                SupplyLine.objects.create(
                    supply=opening_supply,
                    material=item.material,
                    form=line_form,
                    width=dims["width"],
                    height=dims["height"],
                    length=dims["length"],
                    sheet_count=dims["sheet_count"],
                    quantity=item.area,
                    cost=item.value,
                    price_known=True,
                    code=item.old_code,
                    roll=new_roll,
                )
                _restore_placements(new_roll, item.placements, item.area)

            # Восстанавливаем исходную цену закупа, если партия была нулевой стоимости.
            for mat_id, old_price in old_prices.items():
                if old_price > 0:
                    Material.objects.filter(pk=mat_id, purchase_price=ZERO).update(purchase_price=old_price)

        AuditLog.record(
            user,
            f"Чистый старт финчасти на {as_of:%d.%m.%Y}: перенесено {len(captured)} партий "
            f"({materials_count} материалов) на сумму {opening_value} сом",
            kind="settings",
        )

        result["checks"] = _verify_invariants(as_of, opening_value)

    return result
