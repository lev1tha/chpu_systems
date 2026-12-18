"""Без согласия инвестора не проходит только закупка и оплата поставщику (D-240, D-260)."""
from datetime import date
from decimal import Decimal

from accounts.models import User
from approvals.models import ApprovalRequest
from audit.models import AuditLog
from finance.models import CashEntry, ExpenseEntry, ExpenseKind, Participant
from finance.reports.balance import balance
from warehouse.models import Roll, Supply, stock_value_total
from warehouse.tests_recheck_stock import SUPPLIES, Base

D = Decimal
URL = "/api/approvals/"
S = ApprovalRequest.Status


class ApprovalTests(Base):
    def setUp(self):
        super().setUp()
        self.first = self.supply("А-1", "2026-10-01", [self.sheet_line(10, 1000)])   # до инвестора — сразу
        self.osh = User.objects.create_user(username="osh", password="x", role=User.Role.INVESTOR)
        self.person = Participant.objects.create(name="Ош Принт", user=self.osh)

    def as_(self, user):
        self.client.force_authenticate(user)
        return self.client

    def post_supply(self, number="А-2", cost=2000, expect=202, **extra):
        r = self.as_(self.admin).post(SUPPLIES, {
            "number": number, "supplier": self.sup.id, "received_on": "2026-10-05", "lines": [self.sheet_line(10, cost)],
            **extra}, format="json")
        self.assertEqual(r.status_code, expect, r.content)
        return r.json()

    def decide(self, pk, what="approve", user=None, expect=200, **data):
        r = self.as_(user or self.osh).post(f"{URL}{pk}/{what}/", data, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def test_nothing_changes_until_the_investor_agrees(self):
        logs = AuditLog.objects.count()
        got = self.post_supply(stakes=[{"participant": self.person.pk, "amount": "1000"}], cargo={"amount": "100"})
        self.assertEqual((Supply.objects.count(), stock_value_total(), AuditLog.objects.count()), (1, D("1000.00"), logs))
        item = self.as_(self.osh).get(f"{URL}{got['approval']}/").data
        self.assertIn("А-2", item["summary"])
        # Инвестор видит, кто сколько дал: 1 000 из 2 100 вместе с карго.
        shown = item["details"]["supply"]
        self.assertEqual(D(str(shown["landed_total"])), D("2100"))
        self.assertEqual({s["name"]: D(str(s["amount"])) for s in shown["stakes"]}, {"Ош Принт": D("1000"), "Собственник": D("1100")})
        self.assertEqual(self.decide(got["approval"])["status"], S.APPROVED)
        supply = Supply.objects.get(number="А-2")
        self.assertEqual((supply.created_by, stock_value_total()), (self.admin, D("3100.00")))
        self.assertEqual(balance(date(2026, 10, 10))["gap_parts"], [])
        self.decide(got["approval"], expect=400)
        self.assertEqual(Supply.objects.filter(number="А-2").count(), 1)

    def test_rejection_and_withdrawal(self):
        first, second = self.post_supply("А-2"), self.post_supply("А-3")
        done = self.decide(first["approval"], "reject", note="не моя сумма")
        self.assertEqual((done["status"], done["note"]), (S.REJECTED, "не моя сумма"))
        self.decide(second["approval"], "cancel", user=self.keeper, expect=404)
        self.decide(second["approval"], "cancel", user=self.admin)
        self.assertEqual(Supply.objects.count(), 1)

    def test_only_purchases_wait(self):
        """Расходы, закрытие периода и пересчёт идут сразу; закупку держит инвестор (D-260)."""
        kind = ExpenseKind.objects.filter(role=ExpenseKind.Role.OPEX).first()
        c = self.as_(self.admin)
        r = c.post("/api/finance/expense-entries/", {
            "kind": kind.pk, "amount": "500", "spent_at": "2026-10-05", "account": "CASH", "confirm_negative": True}, format="json")
        self.assertEqual(r.status_code, 201, r.content)
        self.assertEqual(CashEntry.balance(), D("-500"))
        self.assertEqual(c.delete(f"{SUPPLIES}{self.first['id']}/").status_code, 202)
        self.assertEqual(c.patch("/api/finance/period/", {"closed_through": "2026-10-02"}, format="json").status_code, 200)
        self.assertEqual(Supply.objects.count(), 1)
        self.assertEqual(ApprovalRequest.objects.count(), 1)

    def test_what_waits_for_consent(self):
        from approvals.engine import area_of
        waits = ("/api/warehouse/supplies/", "/api/warehouse/supplies/5/pay/", "/api/warehouse/supplies/5/stakes/",
                 "/api/warehouse/purchase-invoices/", "/api/warehouse/purchase-invoices/3/receive/",
                 "/api/warehouse/supplier-payments/", "/api/warehouse/supplier-payments/2/apply/",
                 "/api/warehouse/supplier-opening-debts/", "/api/warehouse/rolls/7/pay-supplier/")
        for path in waits:
            self.assertEqual(area_of(path, "POST"), "WAREHOUSE", path)
        free = ("/api/finance/expense-entries/", "/api/finance/cash/", "/api/finance/tax-rates/1/",
                "/api/finance/period/", "/api/warehouse/materials/count/", "/api/warehouse/waste/",
                "/api/warehouse/materials/", "/api/warehouse/transfers/", "/api/warehouse/supplies/preview/")
        for path in free:
            self.assertIsNone(area_of(path, "POST"), path)
        self.assertIsNone(area_of("/api/warehouse/supplies/", "GET"))

    def test_sales_go_without_consent(self):
        r = self.as_(self.admin).post("/api/sales/receipts/checkout/", {
            "payment_method": "CASH", "pay_full": True,
            "items": [{"type": "MATERIAL", "material": self.m.id, "mode": "PIECE", "quantity": "1"}]}, format="json")
        self.assertEqual(r.status_code, 201, r.data)

    def test_mistakes_are_told_at_once(self):
        self.assertIn("detail", self.post_supply("А-1", cost=1000, expect=409, received_on="2026-10-02"))      # похоже на повтор
        r = self.as_(self.keeper).delete(f"{SUPPLIES}{self.first['id']}/")
        self.assertEqual(r.status_code, 403)
        self.assertFalse(ApprovalRequest.objects.exists())

    def test_same_request_twice_is_one(self):
        self.assertEqual(self.post_supply()["approval"], self.post_supply()["approval"])

    def test_agreed_but_no_longer_possible(self):
        r = self.as_(self.admin).delete(f"{SUPPLIES}{self.first['id']}/")
        self.test_sales_go_without_consent()
        done = self.decide(r.json()["approval"])
        self.assertEqual(done["status"], S.FAILED)
        self.assertIn("резали", done["note"])
        self.assertEqual(Roll.objects.count(), 1)

    def test_two_investors_must_both_agree(self):
        other = User.objects.create_user(username="second", password="x", role=User.Role.INVESTOR)
        pk = self.post_supply()["approval"]
        self.assertEqual(self.decide(pk)["status"], S.PENDING)
        self.assertEqual(self.as_(self.osh).get(f"{URL}summary/").data, {"enabled": True, "waiting": 0})
        self.assertEqual(self.decide(pk, user=other)["status"], S.APPROVED)

    def test_investor_only_looks_and_agrees(self):
        c = self.as_(self.osh)
        self.assertEqual(c.get(SUPPLIES).status_code, 200)
        self.assertEqual(c.get("/api/finance/home/").status_code, 200)
        for url in (SUPPLIES, "/api/finance/cash/", "/api/sales/receipts/checkout/", "/api/clients/clients/"):
            self.assertEqual(c.post(url, {}, format="json").status_code, 403, url)
        pk = self.post_supply()["approval"]
        for user in (self.admin, self.keeper):
            self.assertIn(self.as_(user).post(f"{URL}{pk}/approve/").status_code, (403, 404))
        self.assertEqual(Supply.objects.count(), 1)

    def test_consent_cannot_be_switched_off_behind_his_back(self):
        c = self.as_(self.admin)
        url = f"/api/staff/users/{self.osh.pk}/"
        self.assertEqual(c.patch(url, {"is_active": False}, format="json").status_code, 202)
        self.assertEqual(c.patch(url, {"role": "ACCOUNTANT"}, format="json").status_code, 202)
        self.assertEqual(c.post(f"{url}set-password/", {"password": "Zx9-новый-пароль"}, format="json").status_code, 403)
        self.osh.refresh_from_db()
        self.assertTrue(self.osh.is_active and self.osh.role == User.Role.INVESTOR)

    def test_storekeeper_sees_only_his_own(self):
        self.post_supply()
        self.assertEqual(len(self.as_(self.keeper).get(URL).data["results"]), 0)
        self.assertEqual(self.client.get(f"{URL}summary/").data["waiting"], 0)

    def test_storekeeper_receives_an_order_without_money_on_the_screen(self):
        order = {"body": {"number": "З-1", "supplier": self.sup.id, "lines": [self.sheet_line(5, 900)]}, "form": {}}
        made = self.as_(self.admin).post("/api/warehouse/purchase-invoices/", order, format="json").json()
        self.decide(made["approval"])
        pk = self.as_(self.admin).get("/api/warehouse/purchase-invoices/").data[0]["id"]
        got = self.as_(self.keeper).post(f"/api/warehouse/purchase-invoices/{pk}/receive/", {}, format="json").json()
        mine = self.as_(self.keeper).get(f"{URL}{got['approval']}/").data
        self.assertEqual((mine["details"], "900" in mine["summary"]), ({}, False))
        self.assertEqual(self.as_(self.osh).get(f"{URL}{got['approval']}/").data["details"]["supply"]["total_cost"], "900.00")
        self.decide(got["approval"])
        self.assertFalse(Supply.objects.get(number="З-1").funds_known)     # чьи деньги — скажет администратор

    def test_without_investor_everything_is_immediate(self):
        User.objects.filter(pk=self.osh.pk).update(is_active=False)
        self.post_supply(expect=201)
        self.assertFalse(ApprovalRequest.objects.exists())
