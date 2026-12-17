"""Финансы v3, Ф-3: карго входит в себестоимость партии.

Пример владельца: первая партия листа — по 140, вторая с карго — по 160.
Во всех случаях держим одно правило: закуп − себестоимость = склад, то есть
«Не объяснено» и разрыв склада — ноль.
"""
from datetime import date
from decimal import Decimal

from audit.models import AuditLog
from clients.models import Client
from finance.models import CashEntry
from finance.reports.balance import balance
from finance.reports.bridge import bridge
from finance.reports.pnl import pnl
from finance.tests_v3_reports import check_drills
from sales.models import TransactionItem
from warehouse.models import CargoAdjustment, Roll, Supplier, Supply, stock_value_total
from warehouse.supplier_ledger import supplier_balance
from warehouse.tests_recheck_stock import SUPPLIES, Base

D = Decimal
OCT = (date(2026, 10, 1), date(2026, 10, 10))


class CargoBase(Base):
    def setUp(self):
        super().setUp()
        self.carrier = Supplier.objects.create(name="Карго-Экспресс")

    def cargo(self, supply_id, amount, expect=201, **extra):
        r = self.client.post(f"{SUPPLIES}{supply_id}/cargo/",
                             {"amount": str(amount), "supplier": self.carrier.id, **extra}, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def sell(self, qty, day="2026-10-05", price=None, roll=None):
        item = {"type": "MATERIAL", "material": self.m.id, "mode": "PIECE", "quantity": str(qty)}
        if roll:
            item["roll"] = roll
        r = self.client.post("/api/sales/receipts/checkout/", {
            "payment_method": "CASH", "pay_full": True, "order_date": day, "items": [item],
            "confirmed_warnings": ["line_total_high"]}, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        return r.data

    def assertWhole(self):
        """Склад, закуп, себестоимость, долг — сходятся; цифры раскладываются."""
        for day in (4, 5, 6, 7, 8, 9, 10):
            b = balance(date(2026, 10, day))
            self.assertEqual(b["gap_parts"], [], f"{day}.10")
        self.assertEqual(bridge(*OCT)["unexplained"], D("0"))
        check_drills(self, *OCT)


class LandedCostTests(CargoBase):
    def test_second_lot_costs_160_not_140(self):
        self.supply("A-1", "2026-10-01", [self.sheet_line(100, 14000)])
        self.supply("A-2", "2026-10-02", [self.sheet_line(100, 14000)],
                    cargo={"amount": "2000", "supplier": self.carrier.id})
        lots = self.client.get(f"/api/warehouse/materials/{self.m.id}/lots/").data["lots"]
        self.assertEqual([(x["purchase_unit"], x["cargo_unit"], x["full_unit"], x["state"]) for x in lots], [
            (D("140.00"), D("0.00"), D("140.00"), "SELLING"), (D("140.00"), D("20.00"), D("160.00"), "QUEUE")])
        # Продажа через край партии: 100 по 140 и 10 по 160.
        sale = self.sell(110)
        self.assertEqual(D(str(sale["cost_total"])), D("15600.00"))
        self.assertEqual(stock_value_total(), D("14400.00"))
        self.assertWhole()

    def test_carrier_has_its_own_debt(self):
        doc = self.supply("A-1", "2026-10-01", [self.sheet_line(10, 1000)])
        self.cargo(doc["id"], 300, received_on="2026-10-03")
        self.assertEqual(Supply.objects.get(pk=doc["id"]).debt, D("1000.00"))
        self.assertEqual(supplier_balance(self.carrier)["owe"], D("300.00"))
        unpaid = self.client.get(f"{SUPPLIES}?unpaid=1").data
        rows = unpaid.get("results", unpaid)
        self.assertEqual(len(rows), 2)
        listed = self.client.get(SUPPLIES).data
        self.assertEqual(len(listed.get("results", listed)), 1)
        cargo = Supply.objects.get(cargo_for=doc["id"])
        r = self.client.post(f"{SUPPLIES}{cargo.pk}/pay/", {"account": "CASH"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(Supply.objects.get(pk=cargo.pk).debt, D("0"))
        self.assertEqual(CashEntry.balance(), D("-300"))
        self.assertWhole()

    def test_split_by_sum_area_and_quantity_is_exact(self):
        lines = [self.sheet_line(1, 100), self.sheet_line(2, 100), self.sheet_line(4, 800)]
        for basis, expect in (("SUM", ["10.00", "10.00", "80.00"]), ("AREA", ["14.29", "28.57", "57.14"]),
                              ("QTY", ["14.29", "28.57", "57.14"])):
            doc = self.supply(f"B-{basis}", "2026-10-01", lines, force=True)
            got = self.cargo(doc["id"], 100, basis=basis, received_on="2026-10-01")
            self.assertEqual([str(ln["cargo_cost"]) for ln in got["lines"]], expect, basis)
        self.assertWhole()

    def test_foreign_cargo_is_paid_in_its_currency(self):
        doc = self.supply("A-1", "2026-10-01", [self.sheet_line(10, 1000)])
        self.cargo(doc["id"], 100, currency="USD", rate="88", received_on="2026-10-02")
        cargo = Supply.objects.get(cargo_for=doc["id"])
        self.assertEqual((cargo.cargo_amount, cargo.debt_foreign), (D("8800.00"), D("100.00")))
        r = self.client.post(f"{SUPPLIES}{cargo.pk}/pay/", {"account": "BANK", "rate": "89"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(Supply.objects.get(pk=cargo.pk).debt, D("0"))
        self.assertEqual(CashEntry.balance("BANK"), D("-8900"))
        self.assertWhole()

    def test_paid_at_once(self):
        doc = self.supply("A-1", "2026-10-01", [self.sheet_line(10, 1000)])
        self.cargo(doc["id"], 500, paid_account="CASH", received_on="2026-10-02")
        self.assertEqual(Supply.objects.get(cargo_for=doc["id"]).debt, D("0"))
        self.assertEqual(CashEntry.balance("CASH"), D("-500"))
        self.assertWhole()


class LateCargoTests(CargoBase):
    """Карго пришло, когда 4 из 10 листов уже продали."""

    def setUp(self):
        super().setUp()
        self.doc = self.supply("A-1", "2026-10-01", [self.sheet_line(10, 1400)])
        self.sale = self.sell(4, "2026-10-04")

    def test_sold_part_goes_to_cost_and_the_rest_to_stock(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        self.assertEqual(stock_value_total(), D("960.00"))            # 6 × 160
        p = pnl(*OCT)
        self.assertEqual((p["cogs_material"], p["cogs_cargo"]), (D("560.00"), D("80.00")))
        self.assertEqual(CargoAdjustment.objects.get().happened_on, date(2026, 10, 6))
        # Чек не переписан, а новый продаётся уже по 160.
        self.assertEqual(TransactionItem.objects.get().cost_total, D("560.00"))
        self.assertEqual(D(str(self.sell(1, "2026-10-07")["cost_total"])), D("160.00"))
        self.assertWhole()

    def test_cargo_dated_before_a_sale_typed_later(self):
        """Карго от 2.10 внесли 10.10: проданное 4.10 получает его своим днём."""
        self.cargo(self.doc["id"], 200, received_on="2026-10-02")
        adj = CargoAdjustment.objects.get()
        self.assertEqual((adj.happened_on, adj.amount), (date(2026, 10, 4), D("80.00")))
        self.assertWhole()

    def refund(self, **extra):
        r = self.client.post(f"/api/sales/receipts/{self.sale['id']}/refund/", extra, format="json")
        self.assertEqual(r.status_code, 200, r.data)

    def test_return_of_goods_sold_before_the_cargo(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        self.refund()
        self.assertEqual(stock_value_total(), D("1600.00"))
        self.assertEqual(pnl(*OCT)["cogs_total"], D("0.00"))
        self.assertWhole()

    def test_partial_return(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        item = TransactionItem.objects.get()
        self.refund(quantities=[{"id": item.pk, "quantity": "1"}])
        self.assertEqual(pnl(*OCT)["cogs_total"] + stock_value_total(), D("1600.00"))
        self.assertWhole()

    def test_removing_cargo_puts_everything_back(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        cargo = Supply.objects.get(cargo_for=self.doc["id"])
        self.assertEqual(self.client.delete(f"{SUPPLIES}{cargo.pk}/").status_code, 204)
        self.assertEqual(stock_value_total(), D("840.00"))
        self.assertEqual(pnl(*OCT)["cogs_total"], D("560.00"))
        self.m.refresh_from_db()
        self.assertEqual(self.m.purchase_price, Roll.objects.get().cost_per_sqm)
        self.assertWhole()

    def test_removing_cargo_after_a_sale_with_it(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        self.sell(2, "2026-10-07")
        cargo = Supply.objects.get(cargo_for=self.doc["id"])
        self.assertEqual(self.client.delete(f"{SUPPLIES}{cargo.pk}/").status_code, 204)
        self.assertEqual(stock_value_total(), D("560.00"))
        self.assertEqual(pnl(*OCT)["cogs_total"], D("840.00"))
        self.assertWhole()
        self.refund()
        self.assertEqual(stock_value_total() + pnl(*OCT)["cogs_total"], D("1400.00"))
        self.assertWhole()

    def test_two_cargos_add_up(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        self.cargo(self.doc["id"], 100, received_on="2026-10-07")
        self.assertEqual(Roll.objects.get().full_cost, D("1700.00"))
        self.assertEqual(stock_value_total(), D("1020.00"))
        self.assertWhole()

    def test_closed_month_is_not_touched(self):
        self.close("2026-10-05")
        self.cargo(self.doc["id"], 200, expect=400, received_on="2026-10-04")
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        self.assertEqual(CargoAdjustment.objects.get().happened_on, date(2026, 10, 6))

    def test_cancelling_supply_takes_its_cargo_along(self):
        """D-219: карго уходит вместе с накладной, всё как до прихода."""
        stock, net = stock_value_total(), pnl(*OCT)["net_profit"]
        qty = type(self.m).objects.get(pk=self.m.pk).quantity
        doc = self.supply("A-9", "2026-10-02", [self.sheet_line(1, 100)])
        self.cargo(doc["id"], 10, received_on="2026-10-02", paid_account="CASH")
        self.cargo(doc["id"], 20, received_on="2026-10-03")
        r = self.client.delete(f"{SUPPLIES}{doc['id']}/")
        self.assertEqual(r.status_code, 204, r.data)
        self.assertFalse(Supply.objects.filter(cargo_for=doc["id"]).exists())
        self.assertEqual(stock_value_total(), stock)
        self.assertEqual(pnl(*OCT)["net_profit"], net)
        self.assertEqual(type(self.m).objects.get(pk=self.m.pk).quantity, qty)
        self.assertEqual(supplier_balance(self.carrier)["saldo"], 0)
        # Заплатили 10 — вернулось 10: исходная запись осталась, рядом встречная.
        self.assertEqual(sum(e.signed_amount for e in CashEntry.objects.filter(article="SUPPLIER")), 0)
        log = AuditLog.objects.filter(action__startswith="Отменена приходная накладная").latest("pk").action
        self.assertIn("карго 10 сом", log)
        self.assertIn("карго 20 сом", log)
        self.assertWhole()

    def test_cancelling_after_return_to_supplier(self):
        stock, net = stock_value_total(), pnl(*OCT)["net_profit"]
        doc = self.supply("A-9", "2026-10-02", [self.sheet_line(2, 200)])
        self.cargo(doc["id"], 20, received_on="2026-10-02")
        r = self.client.post(f"{SUPPLIES}{doc['id']}/return/", {
            "lines": [{"line": doc["lines"][0]["id"], "quantity": "1"}],
            "returned_on": "2026-10-08", "mode": "CREDIT"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(self.client.delete(f"{SUPPLIES}{doc['id']}/").status_code, 204)
        self.assertEqual(stock_value_total(), stock)
        self.assertEqual(pnl(*OCT)["net_profit"], net)
        self.assertWhole()

    def test_refused_cancel_keeps_the_cargo(self):
        """Из накладной продавали — отказ, и карго остаётся на месте."""
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        r = self.client.delete(f"{SUPPLIES}{self.doc['id']}/")
        self.assertEqual(r.status_code, 400)
        self.assertIn("уже резали", r.data["detail"])
        self.assertEqual(Roll.objects.get().full_cost, D("1600.00"))
        self.assertWhole()

    def test_cargo_of_a_closed_day_blocks_the_cancel(self):
        doc = self.supply("A-9", "2026-10-07", [self.sheet_line(1, 100)])
        self.cargo(doc["id"], 10, received_on="2026-10-07")
        self.close("2026-10-07")
        self.assertEqual(self.client.delete(f"{SUPPLIES}{doc['id']}/").status_code, 400)
        self.assertTrue(Supply.objects.filter(cargo_for=doc["id"]).exists())

    def test_goods_returned_to_the_supplier(self):
        """Поставщик возвращает цену товара; карго за него остаётся расходом."""
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        r = self.client.post(f"{SUPPLIES}{self.doc['id']}/return/", {
            "lines": [{"line": self.doc["lines"][0]["id"], "quantity": "1"}],
            "returned_on": "2026-10-08", "mode": "CREDIT"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(Supply.objects.get(pk=self.doc["id"]).returned_after, D("140.00"))
        self.assertEqual(stock_value_total(), D("800.00"))
        self.assertEqual(pnl(*OCT)["cogs_cargo"], D("100.00"))
        self.assertWhole()

    def test_price_correction_keeps_the_cargo(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        self.sell(1, "2026-10-07")
        r = self.client.post("/api/warehouse/lot-correction/apply/", {
            "roll": Roll.objects.get().pk, "purchase_cost": "1500"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        lot = Roll.objects.get()
        self.assertEqual((lot.purchase_cost, lot.cargo_cost), (D("1500.00"), D("200.00")))
        self.assertEqual(stock_value_total(), D("850.00"))
        self.assertWhole()
        self.refund()
        self.assertWhole()

    def test_write_off_after_cargo(self):
        self.cargo(self.doc["id"], 200, received_on="2026-10-06")
        r = self.client.post("/api/warehouse/materials/adjust/", {
            "material": self.m.id, "counted_sheets": "5", "happened_on": "2026-10-08",
            "reason": "брак"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(pnl(*OCT)["losses"], D("160.00"))
        self.assertWhole()


class CargoRightsTests(CargoBase):
    def test_bad_input_is_explained(self):
        doc = self.supply("A-1", "2026-10-02", [self.sheet_line(10, 1000)])
        for body in ({"amount": "0"}, {"amount": "-5"}, {"amount": "abc"}, {"amount": ""},
                     {"amount": "10", "received_on": "2026-10-01"}, {"amount": "10", "received_on": "2027-01-01"},
                     {"amount": "10", "basis": "ZZZ"}, {"amount": "10", "currency": "USD"},
                     {"amount": "10", "supplier": 99999}, {"amount": "10", "paid_account": "CARD"},
                     {"amount": "NaN"}):
            r = self.client.post(f"{SUPPLIES}{doc['id']}/cargo/", body, format="json")
            self.assertEqual(r.status_code, 400, body)
            self.assertTrue(r.data["detail"])
        self.assertFalse(Supply.objects.filter(cargo_for__isnull=False).exists())

    def test_storekeeper_sees_no_money(self):
        doc = self.supply("A-1", "2026-10-02", [self.sheet_line(10, 1000)])
        self.cargo(doc["id"], 100, received_on="2026-10-02")
        self.client.force_authenticate(self.keeper)
        data = self.client.get(f"{SUPPLIES}{doc['id']}/").data
        for key in ("cargos", "stakes", "cargo_total", "landed_total"):
            self.assertIsNone(data[key], key)
        self.assertIsNone(data["lines"][0]["cargo_cost"])
        self.assertEqual(self.client.get(f"/api/warehouse/materials/{self.m.id}/lots/").status_code, 403)
        self.assertEqual(self.client.post(f"{SUPPLIES}{doc['id']}/cargo/", {"amount": "1"}).status_code, 403)
        self.client.force_authenticate(self.keeper)
        r = self.client.post(SUPPLIES, {"number": "K", "received_on": "2026-10-02", "cargo": {"amount": "5"},
                                        "lines": [self.sheet_line(1, 1)]}, format="json")
        self.assertEqual(r.status_code, 403)

    def test_failed_cargo_rolls_the_supply_back(self):
        self.supply("A-1", "2026-10-02", [self.sheet_line(10, 1000)], expect=400, cargo={"amount": "-1"})
        self.assertFalse(Supply.objects.exists())
        self.assertFalse(Client.objects.exists())
