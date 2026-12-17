"""Ставку налога меняет администратор, инвестор видит изменение и ход продаж
(D-256, D-257)."""
from datetime import date, timedelta
from decimal import Decimal as D

from django.utils import timezone

from accounts.models import User
from audit.models import AuditLog
from finance.models import TaxRate
from finance.reports.pnl import pnl
from finance.tests_reports_calc import PnlCase

RATES = "/api/finance/tax-rates/"
PULSE = "/api/finance/sales-pulse/"
OCT, NOV = date(2025, 10, 1), date(2025, 11, 1)


class TaxRateChangeTests(PnlCase):
    def setUp(self):
        super().setUp()
        TaxRate.objects.all().delete()
        self.october = TaxRate.objects.create(valid_from=OCT, rate=D("4"))
        self.sale(date(2025, 10, 5), qty=10)             # 3 000
        self.sale(date(2025, 11, 5), qty=10)             # 3 000

    def last(self):
        return AuditLog.objects.order_by("-pk").values_list("action", flat=True).first()

    def test_half_a_percent_from_a_month_keeps_the_past(self):
        r = self.client.post(RATES, {"valid_from": "2025-11", "rate": "0.5"}, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        self.assertIn("Ставка налога с 11.2025: 4 % → 0,5 %", self.last())
        october, november = pnl(OCT, date(2025, 10, 31)), pnl(NOV, date(2025, 11, 30))
        self.assertEqual((october["tax"], november["tax"]), (D("120.00"), D("15.00")))
        self.assertEqual(november["tax_label"], "Налог (0,5 % от выручки)")

    def test_rate_of_an_existing_record_can_be_corrected(self):
        r = self.client.patch(f"{RATES}{self.october.pk}/", {"rate": "0.5"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(self.last(), "Ставка налога с 10.2025 исправлена: 4 % → 0,5 %")
        self.assertEqual(pnl(OCT, date(2025, 11, 30))["tax"], D("30.00"))

    def test_removed_rate_says_what_comes_back(self):
        november = TaxRate.objects.create(valid_from=NOV, rate=D("0.5"))
        self.assertEqual(self.client.delete(f"{RATES}{november.pk}/").status_code, 204)
        self.assertEqual(self.last(), "Ставка налога с 11.2025 удалена: 0,5 % → 4 %")

    def test_only_the_admin_changes_it(self):
        for role in (User.Role.ACCOUNTANT, User.Role.STOREKEEPER):
            self.client.force_authenticate(User.objects.create_user(username=role, password="x", role=role))
            self.assertEqual(self.client.patch(f"{RATES}{self.october.pk}/", {"rate": "1"}, format="json").status_code, 403)

    def test_investor_reads_old_and_new_rate_before_agreeing(self):
        investor = User.objects.create_user(username="inv", password="x", role=User.Role.INVESTOR)
        r = self.client.patch(f"{RATES}{self.october.pk}/", {"rate": "0.5"}, format="json")
        self.assertEqual(r.status_code, 202, r.content)
        self.assertEqual(TaxRate.rate_for(OCT), D("4"))
        self.client.force_authenticate(investor)
        pk = r.json()["approval"]
        self.assertIn("4 % → 0,5 %", self.client.get(f"/api/approvals/{pk}/").data["summary"])
        self.assertEqual(self.client.post(f"/api/approvals/{pk}/approve/").data["status"], "APPROVED")
        self.assertEqual(TaxRate.rate_for(OCT), D("0.5"))
        self.assertEqual(self.client.get(RATES).data[0]["rate"], "0.50")
        rows = self.client.get("/api/audit/logs/", {"kind": "tax"}).data["results"]
        self.assertEqual([(x["username"], x["action"]) for x in rows],
                         [(self.admin.username, "Ставка налога с 10.2025 исправлена: 4 % → 0,5 %")])


class SalesPulseTests(PnlCase):
    def setUp(self):
        super().setUp()
        self.today = timezone.localdate()
        self.investor = User.objects.create_user(username="inv", password="x", role=User.Role.INVESTOR)

    def pulse(self, user=None):
        self.client.force_authenticate(user or self.investor)
        return self.client.get(PULSE)

    def test_no_sales_yet(self):
        data = self.pulse().data
        self.assertIsNone(data["last"])
        self.assertEqual((data["today"]["revenue"], data["today"]["receipts"], len(data["days"])), (D("0"), 0, 14))

    def test_investor_sees_the_days_and_the_last_sale(self):
        old = self.sale(self.today - timedelta(days=3), qty=2)
        self.sale(self.today - timedelta(days=30), qty=50)
        data = self.pulse().data
        self.assertEqual((data["last"]["id"], data["last"]["total"]), (old.pk, D("600")))
        self.assertEqual((data["today"]["receipts"], data["yesterday"]["receipts"]), (0, 0))
        self.assertEqual((data["week"]["revenue"], data["week"]["receipts"]), (D("600"), 1))
        self.assertEqual((data["days"][3]["date_from"], data["days"][3]["revenue"]), (self.today - timedelta(days=3), D("600")))
        for part in [data["week"], data["month"], *data["days"]]:
            self.assertEqual(part["revenue"], pnl(part["date_from"], part["date_to"])["revenue"], part)

    def test_storekeeper_has_no_access(self):
        keeper = User.objects.create_user(username="sk", password="x", role=User.Role.STOREKEEPER)
        self.assertEqual(self.pulse(keeper).status_code, 403)
