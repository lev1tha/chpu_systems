"""Расходы цеха в ОПиУ разложены по разделам (D-259)."""
from datetime import date
from decimal import Decimal as D

from finance.models import ExpenseKind
from finance.tests_reports_calc import PnlCase

MAR, MAR_END = "2025-03-01", "2025-03-31"
KINDS = "/api/finance/expense-kinds/"


class ExpenseSectionTests(PnlCase):
    def setUp(self):
        super().setUp()
        r = self.client.post(KINDS, {"name": "Командировка", "block": "VARIABLE"}, format="json")
        self.assertEqual((r.status_code, r.data["role"]), (201, "OPEX"), r.data)
        self.trip = ExpenseKind.objects.get(pk=r.data["id"])
        self.expense(self.trip.code, 700, date(2025, 3, 5))
        self.expense("CUTTER", 300, date(2025, 3, 6))
        self.expense("RENT", 1000, date(2025, 3, 7))

    def rows(self):
        r = self.client.get("/api/finance/statement/", {"report": "pnl", "date_from": MAR, "date_to": MAR_END})
        return r.data["rows"]

    def drill(self, line, expect=200):
        r = self.client.get("/api/finance/drill/", {"report": "pnl", "line": line, "date_from": MAR, "date_to": MAR_END})
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def test_sections_add_up_and_open(self):
        rows = {r["key"]: r["amount"] for r in self.rows()}
        self.assertEqual((rows["opex:FIXED"], rows["opex:VARIABLE"], rows["opex"]), (D("-1000"), D("-1000"), D("-2000")))
        for line in ("opex", "opex:FIXED", "opex:VARIABLE"):
            data = self.drill(line)
            self.assertEqual(sum(r["amount"] for r in data["rows"]), data["amount"], line)
            self.assertEqual(data["amount"], rows[line])
        # Раздел без трат — пустой, а не ошибка; несуществующий — ошибка.
        self.assertEqual(self.drill("opex:MATERIALS")["amount"], D("0"))
        self.drill("opex:НЕТ", expect=404)

    def test_moving_between_operating_sections_keeps_the_profit(self):
        before = {r["key"]: r["amount"] for r in self.rows()}
        r = self.client.patch(f"{KINDS}{self.trip.pk}/", {"block": "FIXED"}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        after = {r["key"]: r["amount"] for r in self.rows()}
        self.assertEqual((after["opex:FIXED"], after["opex:VARIABLE"]), (D("-1700"), D("-300")))
        self.assertEqual((after["opex"], after["net"]), (before["opex"], before["net"]))
