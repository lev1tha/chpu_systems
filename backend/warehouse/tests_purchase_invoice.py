"""Счёт на оплату (D-220): сначала счёт, потом товар.

Одно правило на все случаи: до приёмки склад и долг не двигаются, оплата
лежит авансом у поставщика, после приёмки — всё как у обычного прихода, и
Баланс сходится на каждом шаге.
"""
from datetime import date
from decimal import Decimal

from finance.models import CashEntry, Participant
from finance.reports.balance import balance
from finance.reports.pnl import pnl
from warehouse.models import PurchaseInvoice, Roll, Supplier, SupplierPayment, Supply, stock_value_total
from warehouse.supplier_ledger import supplier_balance
from warehouse.tests_recheck_stock import SUPPLIES, Base

D = Decimal
URL = "/api/warehouse/purchase-invoices/"
OCT = (date(2026, 10, 1), date(2026, 10, 10))


class InvoiceTests(Base):
    def body(self, lines=None, **extra):
        return {"number": "С-15", "supplier": self.sup.id, "lines": lines or [self.sheet_line(10, 1000)], **extra}

    def invoice(self, expect=201, pay=None, **extra):
        r = self.client.post(URL, {
            "body": self.body(**extra), "form": {"x": 1}, "issued_on": "2026-10-01", **({"pay": pay} if pay else {}),
        }, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def call(self, invoice, what, expect=200, **data):
        r = self.client.post(f"{URL}{invoice['id']}/{what}/", data, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def bills(self):
        return self.client.get("/api/finance/bills/", {"date_from": "2026-10-01", "date_to": "2026-10-31"}).data

    def assertWhole(self):
        self.assertEqual(balance(date(2026, 10, 10))["gap_parts"], [])

    def test_invoice_moves_neither_stock_nor_debt(self):
        inv = self.invoice()
        self.assertEqual((D(inv["total"]), D(inv["left"])), (D("1000"), D("1000")))
        self.assertEqual(stock_value_total(), 0)
        self.assertEqual(supplier_balance(self.sup)["saldo"], 0)
        self.assertEqual(CashEntry.objects.count(), 0)
        self.assertEqual(pnl(*OCT)["net_profit"], 0)
        row = self.bills()["rows"][0]
        self.assertEqual((row["kind"], row["state"], row["goods"]), ("INVOICE", "UNPAID", "WAITING"))
        self.assertWhole()

    def test_pay_then_receive(self):
        inv = self.invoice()
        self.call(inv, "pay", amount="400", account="CASH", paid_on="2026-10-02")
        self.assertEqual(supplier_balance(self.sup)["advances"], D("400"))
        self.assertEqual(self.bills()["rows"][0]["state"], "PART")
        self.assertWhole()
        self.call(inv, "pay", account="BANK", paid_on="2026-10-03")      # пусто — весь остаток
        self.assertEqual(self.bills()["rows"][0]["state"], "PAID")
        self.call(inv, "pay", 400, amount="1", account="CASH")
        got = self.call(inv, "receive", 201, received_on="2026-10-05")
        supply = Supply.objects.get(pk=got["supply"])
        self.assertEqual((supply.debt, supply.paid_total, supply.number), (D("0"), D("1000"), "С-15"))
        self.assertEqual(stock_value_total(), D("1000.00"))
        self.assertEqual(supplier_balance(self.sup)["advances"], 0)
        self.assertEqual(CashEntry.balance(), D("-1000"))
        self.assertEqual(self.client.get(URL).data, [])
        rows = self.bills()["rows"]
        self.assertEqual([(r["kind"], r["state"], r["goods"]) for r in rows], [("SUPPLY", "PAID", "RECEIVED")])
        self.call(inv, "receive", 400)
        self.assertWhole()

    def test_receipt_without_paper_number_is_named_after_the_invoice(self):
        inv = self.invoice(number="")
        self.call(inv, "receive", 201)
        self.assertEqual(Supply.objects.get().number, f"заявка №{inv['id']}")

    def test_receive_unpaid_makes_a_debt(self):
        inv = self.invoice()
        self.call(inv, "receive", 201, received_on="2026-10-05")
        self.assertEqual(Supply.objects.get().debt, D("1000"))
        self.assertEqual(self.bills()["rows"][0]["kind"], "SUPPLY")
        self.assertWhole()

    def test_goods_differ_from_the_invoice(self):
        """Привезли меньше: приход правят в окне, лишняя оплата остаётся авансом."""
        inv = self.invoice(pay={"account": "CASH"})
        self.supply("С-15", "2026-10-05", [self.sheet_line(8, 800)], invoice=inv["id"])
        self.assertEqual(Supply.objects.get().debt, 0)
        self.assertEqual(supplier_balance(self.sup)["advances"], D("200"))
        self.assertEqual(PurchaseInvoice.objects.get().supply_id, Supply.objects.get().pk)
        self.assertWhole()

    def test_cancelled_receipt_returns_the_invoice(self):
        inv = self.invoice(pay={"account": "CASH"})
        got = self.call(inv, "receive", 201)
        self.assertEqual(self.client.delete(f"{SUPPLIES}{got['supply']}/").status_code, 204)
        back = self.client.get(URL).data
        self.assertEqual([(x["id"], D(x["left"])) for x in back], [(inv["id"], D("0"))])
        self.assertEqual(CashEntry.balance(), D("-1000"))
        self.assertEqual(supplier_balance(self.sup)["advances"], D("1000"))
        self.assertWhole()
        self.call(inv, "receive", 201)
        self.assertEqual(Supply.objects.get().debt, 0)

    def test_cargo_and_shares_wait_for_the_goods(self):
        carrier, person = Supplier.objects.create(name="Карго"), Participant.objects.create(name="Асан")
        inv = self.invoice(cargo={"amount": "100", "supplier": carrier.id},
                           stakes=[{"participant": person.pk, "amount": "880"}])
        self.assertFalse(Supply.objects.exists())
        text = str(inv["lines"]) + inv["supplier_name"]
        self.assertNotIn("Асан", text)      # печать для поставщика берёт только это
        self.call(inv, "receive", 201)
        self.assertEqual(Roll.objects.get().full_cost, D("1100.00"))
        self.assertTrue(Supply.objects.get(cargo_for__isnull=True).stakes.exists() or Roll.objects.get().stakes.exists())
        self.assertWhole()

    def test_foreign_invoice(self):
        line = {**self.sheet_line(10, 0), "cost_fc": "100"}
        line.pop("cost")
        inv = self.invoice(lines=[line], currency="USD", rate="88")
        self.assertEqual((D(inv["total"]), D(inv["total_fc"])), (D("8800"), D("100")))
        self.call(inv, "pay", account="BANK", paid_on="2026-10-02")
        self.call(inv, "receive", 201)
        self.assertEqual(Supply.objects.get().debt, 0)
        self.assertWhole()

    def test_edit_and_delete(self):
        inv = self.invoice(pay={"amount": "300", "account": "CASH"})
        put = lambda cost, **kw: self.client.put(  # noqa: E731
            f"{URL}{inv['id']}/", {"body": self.body([self.sheet_line(1, cost)], **kw), "form": {}}, format="json")
        self.assertEqual(put(200).status_code, 400)
        other = Supplier.objects.create(name="Другой")
        self.assertEqual(put(500, supplier=other.id).status_code, 400)
        r = put(500)
        self.assertEqual((r.status_code, D(r.data["left"]), str(r.data["issued_on"])), (200, D("200"), "2026-10-01"))
        self.assertEqual(self.client.delete(f"{URL}{inv['id']}/").status_code, 204)
        # Деньги уже у поставщика — остаются авансом, а не пропадают.
        self.assertEqual(SupplierPayment.objects.get().invoice_id, None)
        self.assertEqual(supplier_balance(self.sup)["advances"], D("300"))
        self.assertWhole()

    def test_bad_input(self):
        self.invoice(400, supplier=None)
        self.invoice(400, lines=[self.sheet_line(1, 0)])
        self.invoice(400, pay={"amount": "5000", "account": "CASH"})
        self.invoice(400, pay={"amount": "50"})
        self.assertFalse(PurchaseInvoice.objects.exists())

    def test_storekeeper_receives_without_seeing_money(self):
        inv = self.invoice()
        self.client.force_authenticate(self.keeper)
        row = self.client.get(URL).data[0]
        self.assertEqual((row["total"], row["form"], row["lines"][0]["sum"]), (None, None, None))
        self.assertEqual(float(row["lines"][0]["quantity"]), 10)
        self.assertEqual(self.client.post(URL, {"body": self.body()}, format="json").status_code, 403)
        self.call(inv, "pay", 403, account="CASH")
        self.assertEqual(self.client.get("/api/finance/bills/").status_code, 403)
        self.call(inv, "receive", 201)
        self.assertEqual(stock_value_total(), D("1000.00"))
