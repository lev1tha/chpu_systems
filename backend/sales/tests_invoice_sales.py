"""Продажа по счёту (D-236): товар отдан, долг есть, выручка — после
платёжного поручения. На каждом шаге Баланс и сверка сходятся."""
import shutil
import tempfile
from datetime import date
from decimal import Decimal

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import override_settings

from clients.models import Client
from finance.models import CashEntry
from finance.reports.balance import balance
from finance.reports.bridge import bridge
from finance.reports.drill import drill
from finance.reports.pnl import pnl
from sales.models import Payment, PaymentOrder, Receipt, TransactionItem
from warehouse.models import stock_value_total
from warehouse.tests_recheck_stock import Base

D = Decimal
OCT = (date(2026, 10, 1), date(2026, 10, 10))
TMP = tempfile.mkdtemp()
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 64


@override_settings(MEDIA_ROOT=TMP)
class InvoiceSaleTests(Base):
    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(TMP, ignore_errors=True)

    def setUp(self):
        super().setUp()
        self.buyer = Client.objects.create(full_name="ОсОО Покупатель", phone="+996700112233")
        self.supply("A-1", "2026-10-01", [self.sheet_line(10, 10000)])

    def sell(self, qty=2, expect=201, **extra):
        r = self.client.post("/api/sales/receipts/checkout/", {
            "payment_method": "INVOICE", "client_id": self.buyer.pk, "order_date": "2026-10-03",
            "items": [{"type": "MATERIAL", "material": self.m.id, "mode": "PIECE", "quantity": str(qty)}],
            "confirmed_warnings": ["line_total_high"], **extra}, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def order(self, sale, expect=200, file=PNG, name="pp.png", **data):
        return self.call(sale, "payment-order", expect, {
            **({"file": SimpleUploadedFile(name, file)} if file else {}), "paid_on": "2026-10-08", **data})

    def call(self, sale, what, expect=200, data=None, fmt="multipart"):
        r = self.client.post(f"/api/sales/receipts/{sale['id']}/{what}/", data or {}, format=fmt)
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def assertWhole(self):
        for day in (3, 5, 8, 10):
            d = date(2026, 10, day)
            b = balance(d)
            self.assertEqual(b["gap_parts"], [], f"{d}")
            self.assertEqual(bridge(date(2026, 10, 1), d)["unexplained"], 0, f"{d}")
            for row in b["assets"] + b["liabilities"]:
                got = drill("balance", row["key"], d, d)
                self.assertEqual(sum((r["amount"] for r in got["rows"]), D(0)), row["amount"], row["key"])

    def rows(self, day=OCT[1]):
        b = balance(day)
        return {r["key"]: r["amount"] for r in b["assets"] + b["liabilities"]}

    def test_debt_now_revenue_after_the_payment_order(self):
        sale = self.sell(2)                                   # 2 × 7 000, закуп 2 000
        self.assertTrue(sale["awaits_payment"])
        self.assertEqual((D(sale["debt"]), D(sale["amount_paid"])), (D("14000"), 0))
        self.assertEqual(stock_value_total(), D("8000.00"))   # товар уже отдан
        self.assertEqual((pnl(*OCT)["revenue"], pnl(*OCT)["cogs_total"]), (0, 0))
        self.assertEqual(CashEntry.objects.filter(article="SALE").count(), 0)
        rows = self.rows()
        self.assertEqual((rows["receivables"], rows["shipped"], rows["unconfirmed"]), (D("14000"), D("2000"), D("14000")))
        card = self.client.get(f"/api/clients/clients/{self.buyer.pk}/").data
        self.assertEqual(D(str(card["debt"])), D("14000"))
        self.assertWhole()

        done = self.order(sale)
        self.assertFalse(done["awaits_payment"])
        receipt = Receipt.objects.get(pk=sale["id"])
        self.assertEqual(receipt.revenue_recognized_at.astimezone().date(), date(2026, 10, 8))
        self.assertEqual(pnl(date(2026, 10, 1), date(2026, 10, 7))["revenue"], 0)
        self.assertEqual((pnl(*OCT)["revenue"], pnl(*OCT)["cogs_total"]), (D("14000"), D("2000")))
        self.assertNotIn("unconfirmed", self.rows())
        self.assertEqual(self.rows(date(2026, 10, 5))["unconfirmed"], D("14000"))
        self.assertEqual(CashEntry.objects.get(article="SALE").account, "BANK")
        self.assertWhole()

    def test_partial_payment_is_not_revenue_yet(self):
        sale = self.sell(2)
        self.order(sale, amount="5000", paid_on="2026-10-05")
        self.assertEqual(pnl(*OCT)["revenue"], 0)
        self.assertEqual(self.rows()["receivables"], D("9000"))
        self.assertWhole()
        self.order(sale, amount="9000")
        self.assertEqual(pnl(*OCT)["revenue"], D("14000"))
        self.assertEqual(PaymentOrder.objects.count(), 2)
        self.assertWhole()

    def test_bank_payment_needs_the_screenshot(self):
        sale = self.sell()
        self.call(sale, "pay", 400, {"amount": "14000", "method": "MBANK"}, "json")
        self.call(sale, "pay", 400, {}, "json")
        self.order(sale, 400, file=None)
        self.order(sale, 400, name="virus.exe")
        self.order(sale, 400, file=b"<html>", name="pp.png")
        self.order(sale, 400, amount="20000")
        self.order(sale, 400, method="CASH")
        self.order(sale, 400, paid_on="2026-10-01")
        self.assertFalse(Payment.objects.exists() or PaymentOrder.objects.exists())
        # Наличные по счёту видны в ящике — скриншот им не нужен.
        self.call(sale, "pay", 200, {"method": "CASH", "paid_on": "2026-10-09"}, "json")
        self.assertEqual(pnl(*OCT)["revenue"], D("14000"))
        self.assertWhole()

    def test_cancelled_payment_takes_the_revenue_back(self):
        sale = self.sell()
        self.order(sale)
        self.call(sale, "cancel-payment", 200, {"payment": Payment.objects.get().pk, "payment_id": Payment.objects.get().pk}, "json")
        self.assertIsNone(Receipt.objects.get().revenue_recognized_at)
        self.assertEqual(pnl(*OCT)["revenue"], 0)
        self.assertWhole()

    def test_unpay_takes_the_revenue_back(self):
        sale = self.sell()
        self.order(sale)
        self.call(sale, "unpay", 200, {}, "json")
        self.assertIsNone(Receipt.objects.get().revenue_recognized_at)
        self.assertWhole()

    def test_returns_before_the_payment(self):
        sale = self.sell(2)
        item = TransactionItem.objects.get()
        self.call(sale, "refund", 200, {"quantities": [{"id": item.pk, "quantity": "1"}]}, "json")
        self.assertEqual(pnl(*OCT)["revenue"], 0)
        self.assertEqual((self.rows()["unconfirmed"], self.rows()["shipped"]), (D("7000"), D("1000")))
        self.assertWhole()
        self.order(sale, paid_on="2026-10-10")
        self.assertEqual((pnl(*OCT)["revenue"], pnl(*OCT)["cogs_total"]), (D("7000"), D("1000")))
        self.assertEqual(balance(OCT[1])["gap_parts"], [])

    def test_whole_return_before_the_payment(self):
        sale = self.sell(2)
        self.call(sale, "refund", 200, {}, "json")
        self.assertEqual(stock_value_total(), D("10000.00"))
        self.assertEqual(pnl(*OCT)["revenue"], 0)
        self.assertEqual(balance(OCT[1])["gap_parts"], [])

    def test_bad_debt(self):
        sale = self.sell(2)
        self.call(sale, "write-off", 200, {"note": "не заплатит", "reason": "не заплатит"}, "json")
        p = pnl(*OCT)
        self.assertEqual((p["revenue"], p["cogs_total"]), (D("14000"), D("2000")))
        self.assertEqual(balance(OCT[1])["gap_parts"], [])

    def test_money_at_checkout_is_not_taken(self):
        sale = self.sell(1, pay_full=True)
        self.assertEqual((D(sale["amount_paid"]), sale["awaits_payment"]), (0, True))

    def test_cash_prepayment(self):
        sale = self.sell(1, amount_paid="2000")
        self.assertEqual((D(sale["amount_paid"]), D(sale["debt"]), pnl(*OCT)["revenue"]), (D("2000"), D("5000"), 0))
        self.assertEqual(CashEntry.objects.get(article="SALE").account, "CASH")
        self.assertEqual(len(self.client.get("/api/sales/receipts/?awaits=1").data["results"]), 1)
        self.assertWhole()
        self.order(sale)
        self.assertEqual(pnl(*OCT)["revenue"], D("7000"))
        self.assertEqual(len(self.client.get("/api/sales/receipts/?awaits=1").data["results"]), 0)
        self.assertWhole()

    def test_other_sales_are_revenue_at_once(self):
        r = self.sell(1, payment_method="CASH", pay_full=True)
        self.assertFalse(r["awaits_payment"])
        self.assertEqual(pnl(*OCT)["revenue"], D("7000"))
        receipt = Receipt.objects.get()
        self.assertEqual(receipt.sold_at, receipt.revenue_recognized_at)
        self.assertWhole()

    def test_screenshot_is_for_staff_only(self):
        sale = self.sell()
        order = self.order(sale)["payment_orders"][0]
        url = f"/api/sales/receipts/{sale['id']}/payment-order/{order['id']}/"
        self.assertEqual(b"".join(self.client.get(url).streaming_content), PNG)
        self.client.force_authenticate(None)
        self.assertEqual(self.client.get(url).status_code, 401)
