"""Склад проще (D-249…D-254): складовщик принимает и считает сам, цену вписывает администратор."""
import random
from datetime import date
from decimal import Decimal

from accounts.models import User
from approvals.models import ApprovalRequest
from audit.models import AuditLog
from finance.models import Participant
from finance.reports.balance import balance
from sales.models import TransactionItem
from warehouse.models import InventoryLog, Material, PurchaseInvoice, Roll, RollStocktake, Supply, stock_value_total
from warehouse.rolls import lots_area, receive_lot
from warehouse.supplier_ledger import supplier_balance
from warehouse.tests_recheck_stock import SUPPLIES, Base, noon

D = Decimal
INVOICES = "/api/warehouse/purchase-invoices/"
COUNT = "/api/warehouse/materials/count/"
ADJUST = "/api/warehouse/materials/adjust/"
LOGS = "/api/warehouse/inventory-logs/"
SHEET = D("2.9768")


class Simple(Base):
    def setUp(self):
        super().setUp()
        self.glue = Material.objects.create(name="Клей", unit="PIECE", purchase_price=D("50"), price_per_unit=D("90"))
        Material.objects.filter(pk=self.m.pk).update(piece_price=D("200"))

    def as_(self, user):
        self.client.force_authenticate(user)
        return self.client

    def post(self, url, body, expect=200, user=None):
        r = self.as_(user or self.admin).post(url, body, format="json")
        self.assertEqual(r.status_code, expect, r.content)
        return r.json()

    def no_cost(self, count):
        line = self.sheet_line(count, 0)
        line.pop("cost")
        return line

    def receive(self, number="П-1", day="2026-10-05", lines=None, **kw):
        return self.post(SUPPLIES, {"number": number, "supplier": self.sup.id, "received_on": day,
                                    "lines": lines or [self.no_cost(10)]}, 201, user=self.keeper, **kw)

    def sell(self, count):
        return self.post("/api/sales/receipts/checkout/", {
            "payment_method": "CASH", "pay_full": True, "order_date": "2026-10-06",
            "items": [{"type": "MATERIAL", "material": self.m.id, "mode": "PIECE", "quantity": count}],
        }, 201)

    def assertWhole(self):
        self.assertEqual(balance(date(2026, 10, 10))["gap_parts"], [])
        for m in Material.objects.filter(is_roll_material=True):
            self.assertEqual(m.quantity, lots_area(m))


class PriceLaterTests(Simple):
    def test_keeper_receives_without_money_and_admin_prices_it(self):
        self.supply("А-1", "2026-10-01", [self.sheet_line(10, 1000)])
        got = self.receive()
        self.assertEqual((got["lines"][0]["cost"], got["total_cost"], got["price_known"], got["funds_known"]), (None, None, False, False))
        supply = Supply.objects.get(number="П-1")
        self.assertAlmostEqual(supply.total_cost, D("1000"), delta=D("0.5"))          # по прошлому закупу
        self.sell(15)                                                                # 10 из первой, 5 из второй
        line = supply.lines.get()
        url = f"{SUPPLIES}{supply.pk}/prices/"
        self.post(url, {"lines": [{"line": line.pk, "cost": "2000"}]}, 403, user=self.keeper)
        self.post(url, {"lines": []}, 400)
        self.post(url, {"lines": [{"line": line.pk, "cost": "-1"}]}, 400)
        got = self.post(url, {"lines": [{"line": line.pk, "cost": "2000"}], "own_money": True})
        self.assertEqual((got["price_known"], got["funds_known"], D(str(got["total_cost"]))), (True, True, D("2000")))
        # 1 000 + половина второй партии; на полке — вторая половина.
        self.assertEqual(stock_value_total(), D("1000.00"))
        self.assertEqual(TransactionItem.objects.get().cost_total, D("2000.00"))
        self.assertEqual(supplier_balance(self.sup)["saldo"], D("3000"))
        self.assertWhole()
        self.post(url, {"lines": [{"line": line.pk, "cost": "2000"}]}, 400)          # уже вписана

    def test_price_reaches_everything_that_left_the_lot(self):
        """Продали, выбросили, недосчитались, нашли — и только потом узнали цену:
        ушедшее + полка = цена партии до тыйына, Баланс сходится."""
        rng = random.Random(5)
        self.supply("А-1", "2026-10-01", [self.sheet_line(3, "1000.01")])
        for n in range(12):
            self.receive(f"П-{n}", "2026-10-05", [self.no_cost(7), {"material": self.glue.id, "form": "QTY", "quantity": "7"}])
            supply = Supply.objects.get(number=f"П-{n}")
            for _ in range(5):
                kind, count = rng.choice(["sell", "waste", "count", "glue"]), rng.choice([1, 2])
                self.m.refresh_from_db()
                if kind == "sell":
                    self.sell(count)
                elif kind == "waste":
                    self.post("/api/warehouse/waste/", {"lines": [
                        {"material": self.m.id, "form": "AREA", "area": rng.choice(["0.7", "1.33", "2.9768"])}]}, 201, user=self.keeper)
                elif kind == "glue":
                    self.post("/api/warehouse/waste/", {"lines": [{"material": self.glue.id, "form": "QTY", "quantity": "1"}]}, 201, user=self.keeper)
                else:
                    left = self.m.quantity + rng.choice([D("-1.1"), D("0.3")])
                    self.post(ADJUST, {"material": self.m.id, "counted_quantity": str(left)}, user=self.keeper)
                self.assertWhole()
            self.post(f"{SUPPLIES}{supply.pk}/prices/", {"own_money": True, "lines": [
                {"line": ln.pk, "cost": str(D(rng.randint(10000, 999999)) / 100)} for ln in supply.lines.all()]})
            self.assertWhole()

    def test_return_waits_for_the_price(self):
        self.receive()
        supply = Supply.objects.get()
        body = {"lines": [{"line": supply.lines.get().pk, "quantity": 1}], "mode": "CREDIT"}
        self.post(f"{SUPPLIES}{supply.pk}/return/", body, 400)
        self.post(f"{SUPPLIES}{supply.pk}/prices/", {"own_money": True, "lines": [{"line": supply.lines.get().pk, "cost": "777.77"}]})
        self.post(f"{SUPPLIES}{supply.pk}/return/", body)
        self.assertWhole()

    def test_sheets_by_area_need_sizes(self):
        self.receive(lines=[self.no_cost(1)])
        r = self.client.post(SUPPLIES, {"number": "П-9", "received_on": "2026-10-05", "lines": [
            {"material": self.m.id, "form": "QTY", "quantity": "5"}]}, format="json")
        self.assertEqual(r.status_code, 400)

    def test_guess_that_was_right_needs_no_recount(self):
        self.receive(lines=[{"material": self.glue.id, "form": "QTY", "quantity": "10"}])
        supply = Supply.objects.get()
        self.assertEqual(supply.total_cost, D("500.00"))
        got = self.post(f"{SUPPLIES}{supply.pk}/prices/", {"lines": [{"line": supply.lines.get().pk, "cost": "500"}]})
        self.assertEqual((got["price_known"], got["funds_known"]), (True, False))    # про деньги ещё не сказали
        self.assertFalse(InventoryLog.objects.filter(type="CORRECTION").exists())
        self.assertWhole()

    def test_price_and_members_in_one_go(self):
        self.receive()
        supply, person = Supply.objects.get(), Participant.objects.create(name="Асан")
        got = self.post(f"{SUPPLIES}{supply.pk}/prices/", {
            "lines": [{"line": supply.lines.get().pk, "cost": "3000"}],
            "stakes": [{"participant": person.pk, "amount": "1000"}]})
        self.assertEqual({s["name"]: D(str(s["amount"])) for s in got["stakes"]}, {"Асан": D("1000"), "Собственник": D("2000")})
        # Долю больше стоимости не записать — и цена тогда не записывается тоже.
        self.receive("П-2", "2026-10-07")
        second = Supply.objects.get(number="П-2")
        self.post(f"{SUPPLIES}{second.pk}/prices/", {
            "lines": [{"line": second.lines.get().pk, "cost": "100"}],
            "stakes": [{"participant": person.pk, "amount": "5000"}]}, 400)
        self.assertFalse(second.lines.get().price_known)
        self.assertWhole()

    def test_correcting_the_receipt_also_names_the_price(self):
        self.receive()
        line = Supply.objects.get().lines.get()
        self.post("/api/warehouse/lot-correction/apply/", {"roll": line.roll_id, "purchase_cost": "1234"})
        line.refresh_from_db()
        self.assertTrue(line.price_known)

    def test_admin_still_has_to_name_the_sum(self):
        self.supply("А-1", "2026-10-01", [self.no_cost(5)], expect=400)

    def test_list_of_what_waits_for_the_admin(self):
        self.supply("А-1", "2026-10-01", [self.sheet_line(10, 1000)])
        self.receive()
        rows = self.as_(self.admin).get(SUPPLIES, {"todo": 1}).data["results"]
        self.assertEqual([r["number"] for r in rows], ["П-1"])
        self.assertEqual(self.client.get(SUPPLIES, {"material": self.glue.id}).data["results"], [])
        self.assertEqual(len(self.client.get(SUPPLIES, {"material": self.m.id}).data["results"]), 2)


class ReceiveAsBroughtTests(Simple):
    def order(self, **extra):
        return self.post(INVOICES, {"body": {
            "number": "З-1", "supplier": self.sup.id,
            "lines": [self.sheet_line(10, 1000), {"material": self.glue.id, "form": "QTY", "quantity": "20", "cost": "800"}], **extra,
        }, "form": {}, "issued_on": "2026-10-01"}, 201)

    def test_keeper_writes_what_was_brought(self):
        inv = self.order()
        url = f"{INVOICES}{inv['id']}/receive/"
        for bad in ([8], [8, -1], ["много", 1], [0, 0]):
            self.post(url, {"counts": bad}, 400, user=self.keeper)
        self.post(url, {"counts": [8, 0]}, 201, user=self.keeper)
        supply = Supply.objects.get()
        self.assertEqual([(ln.sheet_count, ln.cost, ln.price_known) for ln in supply.lines.all()], [(D("8.00"), D("800.00"), True)])
        self.assertEqual(D(str(PurchaseInvoice.objects.get().total)), D("1800"))     # заявка — как заказывали
        self.assertWhole()

    def test_same_counts_keep_the_order_as_is(self):
        person = Participant.objects.create(name="Асан")
        inv = self.order(stakes=[{"participant": person.pk, "amount": "900"}])
        self.post(f"{INVOICES}{inv['id']}/receive/", {"counts": ["10", "20.00"]}, 201, user=self.keeper)
        supply = Supply.objects.get()
        self.assertEqual((supply.total_cost, supply.stakes.count(), supply.funds_known), (D("1800"), 2, True))

    def test_other_counts_leave_shares_to_the_admin(self):
        person = Participant.objects.create(name="Асан")
        inv = self.order(stakes=[{"participant": person.pk, "amount": "1700"}])
        self.post(f"{INVOICES}{inv['id']}/receive/", {"counts": [2, 20]}, 201, user=self.keeper)
        supply = Supply.objects.get()
        self.assertEqual((supply.total_cost, supply.stakes.count(), supply.funds_known), (D("1000"), 0, False))


class CountTests(Simple):
    def setUp(self):
        super().setUp()
        self.supply("А-1", "2026-10-01", [
            self.sheet_line(10, 1000), {"material": self.glue.id, "form": "QTY", "quantity": "20", "cost": "800"}])
        self.film = Material.objects.create(name="Плёнка", unit="SQM", is_roll_material=True, intake_form="ROLL", roll_width=D("1.2"))
        self.roll = receive_lot(self.film, form=Roll.Form.ROLL, width=D("1.2"), length=D("50"), purchase_cost=D("6000"), received_at=noon(date(2026, 10, 1)))

    def test_whole_stock_in_one_go(self):
        got = self.post(COUNT, {"reason": "обход", "rows": [
            {"material": self.m.id, "counted_sheets": "8", "expected": str(SHEET * 10)},
            {"material": self.glue.id, "counted_quantity": "20", "expected": "20"},
            {"roll": self.roll.id, "counted_metres": "48", "expected": "50"},
        ]}, user=self.keeper)
        self.assertEqual((got["checked"], len(got["changed"])), (3, 2))
        self.m.refresh_from_db()
        self.roll.refresh_from_db()
        self.assertEqual((self.m.quantity, self.roll.metres_remaining), (SHEET * 8, D("48.00")))
        logs = InventoryLog.objects.filter(type="ADJUSTMENT").order_by("id")
        self.assertEqual([x.cost for x in logs], [D("200.00"), D("240.00")])         # сошлось — записи нет
        self.assertEqual(RollStocktake.objects.get().created_by, self.keeper)
        self.assertIn("разошлось 2", AuditLog.objects.order_by("-id").first().action)
        self.assertWhole()

    def test_all_or_nothing(self):
        self.post(COUNT, {"rows": [
            {"material": self.glue.id, "counted_quantity": "1"},
            {"roll": self.roll.id, "counted_metres": "51"},                         # больше, чем принимали
        ]}, 400)
        self.glue.refresh_from_db()
        self.assertEqual(self.glue.quantity, D("20"))
        for rows in ([], [{"material": self.film.id, "counted_quantity": "3"}], [{"material": self.m.id}],
                     [{"material": self.m.id, "counted_sheets": "1"}] * 2,
                     [{"material": self.m.id, "roll": self.roll.id, "counted_metres": "1"}]):
            self.post(COUNT, {"rows": rows}, 400)

    def test_sale_during_the_count_is_not_a_surplus(self):
        self.sell(2)
        body = {"rows": [{"material": self.m.id, "counted_sheets": "10", "expected": str(SHEET * 10)}]}
        self.assertIn("остаток изменился", self.post(COUNT, body, 409)["detail"])
        self.post(ADJUST, {"material": self.m.id, "counted_sheets": "10", "expected": str(SHEET * 10)}, 409)
        self.m.refresh_from_db()
        self.assertEqual(self.m.quantity, SHEET * 8)

    def test_after_consent_the_found_difference_is_applied(self):
        """Насчитали 9 из 10, пока инвестор думал — продали 2: остаётся 7, а не 9."""
        osh = User.objects.create_user(username="osh", password="x", role=User.Role.INVESTOR)
        self.post(COUNT, {"rows": [{"material": self.m.id, "counted_sheets": "9", "expected": str(SHEET * 10)}]}, 202, user=self.keeper)
        self.m.refresh_from_db()
        self.assertEqual(self.m.quantity, SHEET * 10)
        self.sell(2)
        self.post(f"/api/approvals/{ApprovalRequest.objects.get().pk}/approve/", {}, user=osh)
        self.m.refresh_from_db()
        self.assertEqual(self.m.quantity, SHEET * 7)
        self.assertWhole()

    def test_accountant_does_not_count(self):
        acc = User.objects.create_user(username="acc", password="x", role=User.Role.ACCOUNTANT)
        self.post(COUNT, {"rows": [{"material": self.glue.id, "counted_quantity": "1"}]}, 403, user=acc)


class HistoryTests(Simple):
    def test_keeper_sees_where_it_went_but_not_the_prices(self):
        self.supply("А-1", "2026-10-01", [self.sheet_line(10, 31337)])
        line = Supply.objects.get().lines.get()
        self.post("/api/warehouse/lot-correction/apply/", {"roll": line.roll_id, "purchase_cost": "41444"})
        rows = self.as_(self.keeper).get(LOGS, {"material": self.m.id}).json()["results"]
        self.assertEqual(len(rows), 2)
        self.assertEqual({r["supplier_name"] for r in rows}, {"Пластик-Импорт"})
        csv = self.client.get(LOGS, {"export": "csv"}).content.decode("utf-8-sig")
        for text in (str(rows), csv):
            for price in ("31337", "31 337", "41444", "41 444", "сом"):
                self.assertNotIn(price, text)
        self.assertIn("Лист", str(rows))                                             # что пришло — видно
        self.assertIn("41 444", str(self.as_(self.admin).get(LOGS).json()))
