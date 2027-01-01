"""Тесты команды чистого старта финчасти `reset_finance_start`."""
from datetime import date, timedelta
from decimal import Decimal
from io import StringIO

from django.core.management import CommandError, call_command
from django.test import TestCase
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
from finance import opening_cash, recurring
from finance.models import (
    CashEntry,
    CompanyProfile,
    ExpenseEntry,
    ExpenseKind,
    FinanceSettings,
    Participant,
    PayRate,
    PayScheme,
    PayrollAccrual,
    PayrollAdjustment,
    PayrollPayment,
    PeriodLock,
    RecurringExpense,
    TaxRate,
)
from finance.reports import balance, bridge, cashflow, investors, pnl, summary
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
from sales.sale_service import create_sale
from services.models import PrintingService, RateMatrixEntry, ServiceRecipe, ThicknessCoefficient
from warehouse.cargo import post_cargo
from warehouse.invoices import bills as warehouse_bills
from warehouse.models import (
    CargoAdjustment,
    CargoShare,
    InventoryLog,
    InventoryLogLot,
    Leftover,
    LotPlacement,
    Material,
    MaterialPriceTier,
    MaterialType,
    MaterialMonthOpening,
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
from warehouse.stakes import set_stakes
from warehouse.supplies import post_supply


class ResetFinanceStartTests(TestCase):
    def setUp(self):
        self.today = timezone.localdate()
        self.yesterday = self.today - timedelta(days=1)
        self.month_start = self.today.replace(day=1)

        # --- Справочники ---
        self.admin = User.objects.create_superuser("admin_rs", "admin@rs.test", "pass12345", role=User.Role.ADMIN)
        self.store = User.objects.create_user("store_rs", password="pass12345", role=User.Role.STOREKEEPER)
        self.inv_user = User.objects.create_user("inv_rs", password="pass12345", role=User.Role.INVESTOR)
        self.emp = Employee.objects.create(full_name="Мастер Азат", position="Оператор", user=self.store)
        self.scheme = PayScheme.objects.create(
            employee=self.emp,
            valid_from=date(2026, 1, 1),
            salary=Decimal("30000"),
            created_by=self.admin,
        )
        PayRate.objects.create(scheme=self.scheme, work="CUTTING_CNC", percent=Decimal("5"))

        self.mat_type = MaterialType.objects.first() or MaterialType.objects.create(code="sheet_rs", name="Лист")
        self.site_main = ProductionSite.objects.create(code="main_rs", name="Основной")
        self.site_b = ProductionSite.objects.create(code="b_rs", name="Склад Б")

        # 1. Листовой материал (две FIFO-партии по разным ценам + карго + LotPlacement).
        self.sheet = Material.objects.create(
            name="Акрил тест",
            type=self.mat_type,
            production=self.site_main,
            unit=Material.Unit.SQM,
            is_roll_material=True,
            intake_form=Material.IntakeForm.SHEET,
            sheet_width=Decimal("1.00"),
            sheet_height=Decimal("2.00"),
            price_per_sqm=Decimal("1000"),
            price_per_unit=Decimal("1000"),
        )
        MaterialPriceTier.objects.create(material=self.sheet, min_qty=Decimal("5"), price=Decimal("900"))

        # 2. Рулонный материал (ROLL) с частичной продажей и RollStocktake.
        self.roll_mat = Material.objects.create(
            name="Плёнка тест",
            type=self.mat_type,
            production=self.site_main,
            unit=Material.Unit.SQM,
            is_roll_material=True,
            intake_form=Material.IntakeForm.ROLL,
            roll_width=Decimal("1.20"),
            price_per_sqm=Decimal("500"),
            price_per_unit=Decimal("500"),
        )

        # 3. Штучный материал с партией и непартийным хвостом.
        self.piece_mat = Material.objects.create(
            name="Болт тест",
            type=self.mat_type,
            production=self.site_main,
            unit=Material.Unit.PIECE,
            is_roll_material=False,
            price_per_unit=Decimal("25"),
            purchase_price=Decimal("10"),
        )

        # 4. Материал с нулевым остатком.
        self.zero_mat = Material.objects.create(
            name="Пустой тест",
            type=self.mat_type,
            production=self.site_main,
            unit=Material.Unit.PIECE,
            is_roll_material=False,
            quantity=Decimal("0"),
            price_per_unit=Decimal("100"),
        )

        # 5. Материал с отрицательным остатком.
        self.neg_mat = Material.objects.create(
            name="Минусовой тест",
            type=self.mat_type,
            production=self.site_main,
            unit=Material.Unit.PIECE,
            is_roll_material=False,
            quantity=Decimal("-5"),
            price_per_unit=Decimal("50"),
        )

        # 6. Архивный материал с остатком.
        self.arch_mat = Material.objects.create(
            name="Архивный тест",
            type=self.mat_type,
            production=self.site_main,
            unit=Material.Unit.PIECE,
            is_roll_material=False,
            purchase_price=Decimal("100"),
            price_per_unit=Decimal("200"),
            is_archived=True,
        )

        self.service = PrintingService.objects.create(
            name="Резка ЧПУ тест",
            kind=PrintingService.Kind.CUTTING,
            machine=PrintingService.Machine.CNC,
            rate_per_pm=Decimal("100"),
        )
        ServiceRecipe.objects.create(
            service=self.service,
            material=self.piece_mat,
            consumption_per_unit=Decimal("1"),
            consumption_mode=ServiceRecipe.Mode.FIXED,
        )
        ThicknessCoefficient.objects.create(
            kind=PrintingService.Kind.CUTTING,
            thickness_from=Decimal("3"),
            coefficient=Decimal("1.2"),
        )
        RateMatrixEntry.objects.create(
            service=self.service,
            material=self.sheet,
            rate=Decimal("120"),
        )

        self.client_a = Client.objects.create(full_name="Клиент А", phone="+996555000111")
        self.client_b = Client.objects.create(
            full_name="Клиент Б", phone="+996555000222", referred_by=self.client_a
        )
        ClientPrice.objects.create(
            client=self.client_a,
            material=self.piece_mat,
            sale_mode=TransactionItem.SaleMode.PIECE,
            price=Decimal("20"),
            updated_by=self.admin,
        )

        self.supplier = Supplier.objects.create(name="Поставщик Тест")
        self.carrier = Supplier.objects.create(name="Карго Тест")

        self.owner_part = Participant.objects.filter(is_owner=True).first()
        if not self.owner_part:
            self.owner_part = Participant.objects.create(name="Собственник", is_owner=True)
        self.inv_part = Participant.objects.create(name="Инвестор Тест", user=self.inv_user)

        self.rent_kind = ExpenseKind.objects.filter(code="rent").first() or ExpenseKind.objects.create(
            code="rent_rs", name="Аренда тест", block=ExpenseKind.Block.FIXED, role=ExpenseKind.Role.OPEX
        )
        self.equip_kind = ExpenseKind.objects.filter(code=ExpenseKind.EQUIPMENT).first() or ExpenseKind.objects.create(
            code=ExpenseKind.EQUIPMENT,
            name="Оборудование",
            block=ExpenseKind.Block.INVESTMENT,
            role=ExpenseKind.Role.CAPEX,
            is_builtin=True,
        )

        CompanyProfile.load()
        fs = FinanceSettings.load()
        fs.stock_start = Decimal("99999.00")
        fs.save(update_fields=["stock_start", "updated_at"])

        TaxRate.objects.get_or_create(valid_from=date(2026, 1, 1), defaults={"rate": Decimal("4.00")})

        old_month = date(2026, 5, 1)
        past_end = date(2026, 8, 1)
        self.rec_active = RecurringExpense.objects.create(
            kind=self.rent_kind,
            name="Аренда активная",
            amount=Decimal("20000"),
            day=5,
            start_month=old_month,
            is_active=True,
            created_by=self.admin,
        )
        self.rec_expired = RecurringExpense.objects.create(
            kind=self.rent_kind,
            name="Аренда старая",
            amount=Decimal("10000"),
            day=5,
            start_month=old_month,
            until_month=past_end,
            is_active=True,
            created_by=self.admin,
        )

        # --- Операционная история ---
        # Накладная №1: лист (первая FIFO-партия) + карго + доля инвестора.
        self.supply1 = Supply.objects.create(
            number="Н-1",
            supplier=self.supplier,
            received_on=self.yesterday - timedelta(days=5),
            paid_amount=Decimal("1000"),
            paid_account="CASH",
            created_by=self.admin,
        )
        post_supply(
            self.supply1,
            [
                {
                    "material": self.sheet,
                    "form": SupplyLine.Form.SHEET,
                    "width": Decimal("1.00"),
                    "height": Decimal("2.00"),
                    "sheet_count": Decimal("5"),
                    "cost": Decimal("1000"),  # 100 сом/кв.м до карго
                }
            ],
            user=self.admin,
        )
        self.sheet_lot1 = self.supply1.lines.first().roll
        self.cargo1 = post_cargo(
            self.supply1,
            amount=Decimal("200"),  # +20 сом/кв.м -> 120 сом/кв.м
            supplier=self.carrier,
            received_on=self.yesterday - timedelta(days=4),
            user=self.admin,
        )
        set_stakes(
            self.supply1,
            [
                {"participant": self.inv_part.pk, "amount": Decimal("600")},
                {"participant": self.owner_part.pk, "amount": Decimal("600")},
            ],
            user=self.admin,
        )
        LotPlacement.objects.create(roll=self.sheet_lot1, site=self.site_b, area=Decimal("2.0000"))

        # Накладная №2: лист (вторая FIFO-партия дороже) + рулон + штучный + архивный.
        self.supply2 = Supply.objects.create(
            number="Н-2",
            supplier=self.supplier,
            received_on=self.yesterday - timedelta(days=2),
            created_by=self.admin,
        )
        post_supply(
            self.supply2,
            [
                {
                    "material": self.sheet,
                    "form": SupplyLine.Form.SHEET,
                    "width": Decimal("1.00"),
                    "height": Decimal("2.00"),
                    "sheet_count": Decimal("3"),
                    "cost": Decimal("1200"),  # 200 сом/кв.м
                },
                {
                    "material": self.roll_mat,
                    "form": SupplyLine.Form.ROLL,
                    "width": Decimal("1.20"),
                    "length": Decimal("10.00"),
                    "cost": Decimal("2400"),  # 200 сом/кв.м
                },
            ],
            user=self.admin,
        )
        self.sheet_lot2 = self.supply2.lines.get(material=self.sheet).roll
        self.roll_lot = self.supply2.lines.get(material=self.roll_mat).roll
        RollStocktake.objects.create(
            roll=self.roll_lot,
            expected_metres=Decimal("10.00"),
            counted_metres=Decimal("10.00"),
            difference=Decimal("0.00"),
            reason_code=RollStocktake.Reason.OTHER,
            created_by=self.admin,
        )

        # Штучные партии и непартийный хвост для piece_mat + архивный материал.
        self.piece_lot = receive_lot(
            self.piece_mat,
            form=Roll.Form.PIECE,
            sheet_count=Decimal("10"),
            purchase_cost=Decimal("100"),
            code="P1",
            user=self.admin,
            received_at=timezone.now() - timedelta(days=3),
            site=self.site_main,
        )
        # Добавляем хвост сверх партий.
        Material.objects.filter(pk=self.piece_mat.pk).update(quantity=Decimal("14.0000"))

        receive_lot(
            self.arch_mat,
            form=Roll.Form.PIECE,
            sheet_count=Decimal("3"),
            purchase_cost=Decimal("300"),
            code="ARCH",
            user=self.admin,
            received_at=timezone.now() - timedelta(days=3),
        )

        # Платежи поставщику (включая самоссылающийся OFFSET).
        adv_pay = SupplierPayment.objects.create(
            supplier=self.supplier,
            kind=SupplierPayment.Kind.PAYMENT,
            paid_on=self.yesterday - timedelta(days=1),
            account="CASH",
            amount=Decimal("500"),
            created_by=self.admin,
        )
        SupplierPayment.objects.create(
            supplier=self.supplier,
            supply=self.supply2,
            source=adv_pay,
            kind=SupplierPayment.Kind.OFFSET,
            paid_on=self.yesterday,
            account="CASH",
            amount=Decimal("200"),
            created_by=self.admin,
        )
        SupplierOpeningDebt.objects.create(
            supplier=self.supplier,
            as_of=self.yesterday - timedelta(days=10),
            amount=Decimal("300"),
            created_by=self.admin,
        )
        PurchaseInvoice.objects.create(
            number="ЗАЯВКА-1",
            supplier=self.supplier,
            issued_on=self.yesterday,
            total=Decimal("5000"),
            body={"lines": []},
            created_by=self.admin,
        )
        ret = SupplierReturn.objects.create(
            supply=self.supply2,
            supplier=self.supplier,
            returned_on=self.yesterday,
            amount=Decimal("100"),
            created_by=self.admin,
        )
        SupplierReturnLine.objects.create(
            ret=ret,
            material=self.sheet,
            label="Тест",
            quantity=Decimal("1"),
            area=Decimal("0"),
            cost=Decimal("100"),
        )
        StockTransfer.objects.create(
            material=self.sheet,
            from_site=self.site_main,
            to_site=self.site_b,
            area=Decimal("2"),
            cost=Decimal("240"),
            happened_on=self.yesterday,
            created_by=self.admin,
        )
        MaterialMonthOpening.objects.create(
            material=self.sheet,
            year=self.today.year,
            month=self.today.month,
            quantity=Decimal("1"),
            updated_by=self.admin,
        )

        # Продажи: CASH (частично спишет первую партию листа и рулон) и INVOICE.
        self.receipt_cash = create_sale(
            items_data=[
                {
                    "type": TransactionItem.Type.MATERIAL,
                    "material": self.sheet,
                    "sale_mode": TransactionItem.SaleMode.SQM,
                    "quantity": Decimal("1.00"),
                    "width": Decimal("1.00"),
                    "length": Decimal("1.00"),
                    "parts_count": 1,
                },
                {
                    "type": TransactionItem.Type.MATERIAL,
                    "material": self.roll_mat,
                    "sale_mode": TransactionItem.SaleMode.METER,
                    "quantity": Decimal("2.00"),
                    "length": Decimal("2.00"),
                },
            ],
            payment_method=Receipt.PaymentMethod.CASH,
            client=self.client_b,
            cashier=self.admin,
            amount_paid=Decimal("1000"),
        )
        self.receipt_inv = create_sale(
            items_data=[
                {
                    "type": TransactionItem.Type.MATERIAL,
                    "material": self.sheet,
                    "sale_mode": TransactionItem.SaleMode.SQM,
                    "quantity": Decimal("1.00"),
                    "width": Decimal("1.00"),
                    "length": Decimal("1.00"),
                    "parts_count": 1,
                },
            ],
            payment_method=Receipt.PaymentMethod.INVOICE,
            client=self.client_a,
            cashier=self.admin,
        )
        PaymentOrder.objects.create(
            receipt=self.receipt_inv,
            amount=Decimal("500"),
            paid_on=self.today,
            file="payment_orders/test.png",
            created_by=self.admin,
        )
        IdempotencyRecord.objects.create(
            user=self.admin,
            endpoint="checkout",
            key="idem-test-1",
            receipt=self.receipt_cash,
            response_status=201,
        )
        Quote.objects.create(
            client=self.client_a,
            cart={},
            lines=[],
            receipt=self.receipt_cash,
            created_by=self.admin,
        )
        # Полка обрезков + реферальный бонус + возвращённая ссылка.
        self.leftover = Leftover.objects.create(
            material=self.sheet,
            site=self.site_main,
            measure=Leftover.Measure.SQM,
            width=Decimal("0.300"),
            length=Decimal("0.400"),
            pieces=2,
            pieces_left=2,
            source_receipt=self.receipt_cash,
            created_by=self.admin,
        )
        ReturnedItemLot.objects.create(
            item=self.receipt_cash.items.first(),
            roll=self.sheet_lot1,
            area=Decimal("0.1000"),
        )
        adv = ClientAdvance.objects.create(
            client=self.client_a,
            amount=Decimal("300"),
            remaining=Decimal("300"),
            method=ClientAdvance.Method.CASH,
            paid_on=self.today,
            created_by=self.admin,
        )
        BalanceOffset.objects.create(
            client=self.client_a,
            receipt=self.receipt_cash,
            advance=adv,
            source=BalanceOffset.Source.ADVANCE,
            amount=Decimal("50"),
            used_on=self.today,
            created_by=self.admin,
        )
        opening = OpeningBalance.objects.create(
            client=self.client_a,
            kind=OpeningBalance.Kind.DEBT,
            amount=Decimal("400"),
            remaining=Decimal("300"),
            as_of=self.yesterday,
            created_by=self.admin,
        )
        OpeningDebtPayment.objects.create(
            opening=opening,
            amount=Decimal("100"),
            method=OpeningDebtPayment.Method.CASH,
            paid_on=self.today,
            created_by=self.admin,
        )
        ReferralBonus.objects.create(
            referrer=self.client_a,
            referred=self.client_b,
            receipt=self.receipt_cash,
            amount=Decimal("100"),
            accrued_on=self.today,
        )
        ReferralChangeRequest.objects.create(
            client=self.client_b,
            new_referred_by=self.client_a,
            requested_by=self.store,
        )

        # Расходы (обычный, актив-капвложение, платёж по активу), ведомость, касса.
        exp_rent = ExpenseEntry.objects.create(
            kind=self.rent_kind,
            name="Аренда",
            amount=Decimal("1000"),
            spent_at=self.yesterday,
            period=self.month_start,
            created_by=self.admin,
        )
        asset = ExpenseEntry.objects.create(
            kind=self.equip_kind,
            name="Станок",
            amount=Decimal("50000"),
            spent_at=self.yesterday,
            period=self.month_start,
            useful_life_months=60,
            is_cashless=True,
            created_by=self.admin,
        )
        ExpenseEntry.objects.create(
            kind=self.equip_kind,
            name="Платёж за станок",
            amount=Decimal("5000"),
            spent_at=self.today,
            period=self.month_start,
            asset=asset,
            created_by=self.admin,
        )
        CashEntry.objects.create(
            account=CashEntry.Account.CASH,
            kind=CashEntry.Kind.IN,
            article=CashEntry.Article.DEPOSIT,
            amount=Decimal("10000"),
            happened_on=self.yesterday,
            created_by=self.admin,
        )
        PayrollAdjustment.objects.create(
            employee=self.emp,
            month=self.month_start,
            reason=PayrollAdjustment.Reason.FINE,
            amount=Decimal("100"),
            note="Тест",
            created_by=self.admin,
        )
        PayrollAccrual.objects.create(
            employee=self.emp,
            month=self.month_start,
            gross=Decimal("30000"),
            deductions=Decimal("100"),
            amount=Decimal("29900"),
            expense=exp_rent,
            posted_by=self.admin,
        )
        PayrollPayment.objects.create(
            employee=self.emp,
            period=self.month_start,
            paid_on=self.today,
            kind=PayrollPayment.Kind.ADVANCE,
            amount=Decimal("5000"),
            account=CashEntry.Account.CASH,
            created_by=self.admin,
        )

        # Замок периода (создаст StockSnapshot через сигнал).
        lock = PeriodLock.load()
        lock.closed_through = self.yesterday - timedelta(days=20)
        lock.updated_by = self.admin
        lock.save()

        # Согласие инвестора и аудит.
        req = ApprovalRequest.objects.create(
            author=self.admin,
            method="POST",
            path="/api/warehouse/supplies/",
            content_type="application/json",
            body=b"{}",
            summary="Тестовая заявка",
        )
        ApprovalVote.objects.create(request=req, user=self.inv_user)
        AuditLog.record(self.admin, "Тестовая запись", kind="other")

    def _snapshot_materials(self):
        out = {}
        for m in Material.objects.order_by("pk"):
            out[m.pk] = {
                "quantity": m.quantity,
                "stock_value": m.stock_value,
            }
        return out

    def test_dry_run_makes_no_changes(self):
        before_receipts = Receipt.objects.count()
        before_cash = CashEntry.objects.count()
        before_audit = AuditLog.objects.count()
        before_lock = PeriodLock.load().closed_through
        before_stock = stock_value_total(self.today)

        out = StringIO()
        call_command("reset_finance_start", "--as-of", self.today.isoformat(), stdout=out)
        text = out.getvalue()

        self.assertIn("ПРОБНЫЙ ЗАПУСК", text)
        self.assertIn("Изменения НЕ выполнены", text)
        self.assertEqual(Receipt.objects.count(), before_receipts)
        self.assertEqual(CashEntry.objects.count(), before_cash)
        self.assertEqual(AuditLog.objects.count(), before_audit)
        self.assertEqual(PeriodLock.load().closed_through, before_lock)
        self.assertEqual(stock_value_total(self.today), before_stock)

    def test_confirm_resets_history_and_preserves_stock_and_invariants(self):
        pre_stock_total = stock_value_total(self.today).quantize(Decimal("0.01"))
        pre_mats = self._snapshot_materials()
        pre_sheet_lots = [
            (r.remaining_area, r.cost_of(r.remaining_area).quantize(Decimal("0.01")))
            for r in Roll.objects.filter(material=self.sheet, remaining_area__gt=0).order_by("received_at", "pk")
        ]
        pre_counts = {
            "users": User.objects.count(),
            "employees": Employee.objects.count(),
            "pay_schemes": PayScheme.objects.count(),
            "materials": Material.objects.count(),
            "tiers": MaterialPriceTier.objects.count(),
            "services": PrintingService.objects.count(),
            "recipes": ServiceRecipe.objects.count(),
            "matrix": RateMatrixEntry.objects.count(),
            "coefs": ThicknessCoefficient.objects.count(),
            "clients": Client.objects.count(),
            "client_prices": ClientPrice.objects.count(),
            "suppliers": Supplier.objects.count(),
            "expense_kinds": ExpenseKind.objects.count(),
            "participants": Participant.objects.count(),
            "tax_rates": TaxRate.objects.count(),
        }

        out = StringIO()
        call_command("reset_finance_start", "--confirm", "--as-of", self.today.isoformat(), stdout=out)
        self.assertIn("ВЫПОЛНЕНО", out.getvalue())

        # Справочники целы.
        self.assertEqual(User.objects.count(), pre_counts["users"])
        self.assertEqual(Employee.objects.count(), pre_counts["employees"])
        self.assertEqual(PayScheme.objects.count(), pre_counts["pay_schemes"])
        self.assertEqual(Material.objects.count(), pre_counts["materials"])
        self.assertEqual(MaterialPriceTier.objects.count(), pre_counts["tiers"])
        self.assertEqual(PrintingService.objects.count(), pre_counts["services"])
        self.assertEqual(ServiceRecipe.objects.count(), pre_counts["recipes"])
        self.assertEqual(RateMatrixEntry.objects.count(), pre_counts["matrix"])
        self.assertEqual(ThicknessCoefficient.objects.count(), pre_counts["coefs"])
        self.assertEqual(Client.objects.count(), pre_counts["clients"])
        self.assertEqual(ClientPrice.objects.count(), pre_counts["client_prices"])
        self.assertEqual(Supplier.objects.count(), pre_counts["suppliers"])
        self.assertEqual(ExpenseKind.objects.count(), pre_counts["expense_kinds"])
        self.assertEqual(Participant.objects.count(), pre_counts["participants"])
        self.assertEqual(TaxRate.objects.count(), pre_counts["tax_rates"])

        # История полностью очищена.
        for model in (
            ApprovalVote, ApprovalRequest, ReturnedItemLot, TransactionItemLot, PaymentOrder, Payment,
            IdempotencyRecord, Quote, TransactionItem, Receipt, ReferralBonus, ReferralChangeRequest,
            BalanceOffset, OpeningDebtPayment, OpeningBalance, ClientAdvance, PayrollPayment,
            PayrollAccrual, PayrollAdjustment, StockSnapshotLine, StockSnapshot, CargoAdjustment,
            CargoShare, SupplyStake, SupplierReturnLine, SupplierReturn, SupplierPayment,
            PurchaseInvoice, StockTransfer, RollStocktake, SupplierOpeningDebt, MaterialMonthOpening,
            Leftover, CashEntry, ExpenseEntry,
        ):
            self.assertEqual(model.objects.count(), 0, f"{model.__name__} должен быть пуст")

        # В аудите только запись о чистом старте.
        self.assertEqual(AuditLog.objects.count(), 1)
        self.assertIn("Чистый старт финчасти", AuditLog.objects.first().action)

        # Одна накладная начальных остатков.
        self.assertEqual(Supply.objects.count(), 1)
        opening = Supply.objects.first()
        self.assertTrue(opening.is_opening)
        self.assertTrue(opening.funds_known)
        self.assertEqual(opening.received_on, self.today)

        # Замок периода и ручной stock_start сброшены; повторяющиеся траты обновлены.
        self.assertIsNone(PeriodLock.load().closed_through)
        self.assertIsNone(FinanceSettings.load().stock_start)
        self.rec_active.refresh_from_db()
        self.rec_expired.refresh_from_db()
        self.assertEqual(self.rec_active.start_month, self.month_start)
        self.assertTrue(self.rec_active.is_active)
        self.assertFalse(self.rec_expired.is_active)

        # Остатки и стоимости материалов совпадают с предсбросовыми до тыйына.
        for pk, old in pre_mats.items():
            mat = Material.objects.get(pk=pk)
            if pk == self.neg_mat.pk:
                self.assertEqual(mat.quantity, Decimal("0"))
                self.assertEqual(mat.stock_value, Decimal("0"))
            else:
                self.assertEqual(mat.quantity, old["quantity"], f"quantity mismatch for {mat.name}")
                self.assertEqual(mat.stock_value, old["stock_value"], f"stock_value mismatch for {mat.name}")

        # FIFO-порядок партий и размещение по площадке сохранены.
        post_sheet_lots = [
            (r.remaining_area, r.cost_of(r.remaining_area).quantize(Decimal("0.01")))
            for r in Roll.objects.filter(material=self.sheet, remaining_area__gt=0).order_by("received_at", "pk")
        ]
        self.assertEqual(post_sheet_lots, pre_sheet_lots)
        first_sheet_lot = Roll.objects.filter(material=self.sheet).order_by("received_at", "pk").first()
        self.assertTrue(
            LotPlacement.objects.filter(roll=first_sheet_lot, site=self.site_b, area=Decimal("2.0000")).exists()
        )

        # 4 отчёта сходятся.
        p = pnl.pnl(self.today, self.today)
        cf = cashflow.cash_flow(self.today, self.today)
        br = bridge.bridge(self.today, self.today)
        bal = balance.balance(self.today)
        self.assertEqual(p["revenue"], Decimal("0"))
        self.assertEqual(p["cogs_total"], Decimal("0"))
        self.assertEqual(p["net_profit"], Decimal("0"))
        self.assertEqual(cf["opening"], Decimal("0"))
        self.assertEqual(cf["net_flow"], Decimal("0"))
        self.assertEqual(cf["closing"], Decimal("0"))
        self.assertEqual(br["unexplained"], Decimal("0"))
        self.assertEqual(br["net_cash_flow"], Decimal("0"))
        self.assertEqual(bal["gap"], Decimal("0"))
        self.assertTrue(bal["balanced"])
        self.assertEqual(bal["assets_total"], pre_stock_total)
        self.assertEqual(bal["liabilities_total"], Decimal("0"))
        self.assertEqual(bal["equity_total"], pre_stock_total)
        self.assertEqual(summary.supplier_debts()["total"], Decimal("0"))
        self.assertEqual(warehouse_bills(self.today, self.today)["rows"], [])
        inv_rows = investors.investor_liability(self.today)
        self.assertEqual(sum((r["debt"] for r in inv_rows), Decimal("0")), Decimal("0"))
        for row in inv_rows:
            self.assertEqual(row["invested"], Decimal("0"))
            self.assertEqual(row["due"], Decimal("0"))
            self.assertEqual(row["left"], Decimal("0"))
            self.assertEqual(row["supplies"], 0)

        # Жизнь после сброса: FIFO продажа списывает старую партию по цене с карго (120/кв.м).
        new_sale = create_sale(
            items_data=[
                {
                    "type": TransactionItem.Type.MATERIAL,
                    "material": self.sheet,
                    "sale_mode": TransactionItem.SaleMode.SQM,
                    "quantity": Decimal("1.00"),
                    "width": Decimal("1.00"),
                    "length": Decimal("1.00"),
                    "parts_count": 1,
                },
            ],
            payment_method=Receipt.PaymentMethod.CASH,
            client=self.client_a,
            cashier=self.admin,
            amount_paid=Decimal("1000"),
        )
        self.assertEqual(new_sale.items.first().cost_total, Decimal("120.00"))

        # Ввод начальной кассы и запуск recurring не нарушают Баланс и не создают прошлых трат.
        opening_cash.set_opening(
            self.today, self.today, {"CASH": Decimal("5000"), "BANK": Decimal("10000")}, user=self.admin
        )
        rec_res = recurring.generate(today=self.today, user=self.admin)
        self.assertEqual(len(rec_res.get("skipped_closed", [])), 0)
        bal_after = balance.balance(self.today)
        self.assertEqual(bal_after["gap"], Decimal("0"))
        self.assertTrue(bal_after["balanced"])

    def test_keep_flags_preserve_leftovers_and_audit(self):
        audit_before = AuditLog.objects.count()
        leftover_before = Leftover.objects.count()

        call_command(
            "reset_finance_start",
            "--confirm",
            "--as-of",
            self.today.isoformat(),
            "--keep-leftovers",
            "--keep-audit",
            stdout=StringIO(),
        )

        self.assertEqual(Leftover.objects.count(), leftover_before)
        self.assertIsNone(Leftover.objects.first().source_receipt)
        self.assertEqual(AuditLog.objects.count(), audit_before + 1)

    def test_empty_stock_reset(self):
        Roll.objects.all().update(remaining_area=Decimal("0"))
        Material.objects.all().update(quantity=Decimal("0"))

        call_command("reset_finance_start", "--confirm", "--as-of", self.today.isoformat(), stdout=StringIO())

        self.assertEqual(Supply.objects.count(), 0)
        bal = balance.balance(self.today)
        self.assertEqual(bal["assets_total"], Decimal("0"))
        self.assertEqual(bal["gap"], Decimal("0"))

    def test_future_as_of_rejected(self):
        tomorrow = self.today + timedelta(days=1)
        with self.assertRaises(CommandError):
            call_command("reset_finance_start", "--as-of", tomorrow.isoformat(), stdout=StringIO())
