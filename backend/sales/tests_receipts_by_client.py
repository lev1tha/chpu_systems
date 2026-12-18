"""Чеки по людям (2026-12-18): у каждого клиента — все его чеки и весь долг,
по тем же фильтрам, что у списка, а не по одной странице."""
from decimal import Decimal

from rest_framework.test import APITestCase

from accounts.models import User
from clients.models import Client
from sales.models import Receipt
from sales.sale_service import create_sale
from warehouse.models import Material

URL = "/api/sales/receipts/by-client/"


class ReceiptsByClientTests(APITestCase):
    def setUp(self):
        self.admin = User.objects.create_user(username="byc_boss", password="x", role=User.Role.ADMIN)
        self.client.force_authenticate(self.admin)
        self.tahir = Client.objects.create(full_name="Тахир", phone="+996555111222")
        self.firm = Client.objects.create(type=Client.Type.OSOO, company_name="Ак Жол", phone="+996312556677")
        self.mat = Material.objects.create(
            name="Крепёж", unit=Material.Unit.PIECE, quantity=Decimal("1000"),
            price_per_unit=Decimal("100"), piece_price=Decimal("100"), purchase_price=Decimal("40"),
        )
        self.sell(self.tahir, 5, paid=500)      # 500, оплачен
        self.sell(self.tahir, 3, paid=100)      # 300, долг 200
        self.sell(self.firm, 10, paid=0)        # 1000, долг 1000
        self.sell(None, 2, paid=200)            # без клиента

    def sell(self, who, qty, paid):
        return create_sale(
            client=who, cashier=self.admin, payment_method=Receipt.PaymentMethod.CASH,
            items_data=[{"type": "MATERIAL", "material": self.mat, "quantity": qty}],
            amount_paid=Decimal(paid),
        )

    def rows(self, **params):
        r = self.client.get(URL, params)
        self.assertEqual(r.status_code, 200, r.data)
        return r.data["results"]

    def test_groups_with_totals_and_debtors_first(self):
        rows = self.rows()
        self.assertEqual([g["name"] for g in rows], ["Ак Жол", "Тахир", ""])
        firm, tahir, nobody = rows
        self.assertEqual((firm["receipts"], Decimal(firm["debt"]), firm["is_company"]), (1, Decimal("1000"), True))
        self.assertEqual((tahir["receipts"], Decimal(tahir["total"]), Decimal(tahir["debt"])), (2, Decimal("800"), Decimal("200")))
        self.assertEqual(tahir["phone"], "+996555111222")
        self.assertIsNone(nobody["client"])

    def test_filters_apply(self):
        self.assertEqual([g["name"] for g in self.rows(search="Тахир")], ["Тахир"])
        self.assertEqual({g["name"] for g in self.rows(payment_status="PAID")}, {"Тахир", ""})

    def test_receipts_without_client_are_listed(self):
        r = self.client.get("/api/sales/receipts/", {"no_client": "1"})
        self.assertEqual([x["client"] for x in r.data["results"]], [None])
