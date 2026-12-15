"""Чистая прибыль между долевыми участниками (D-231).

Процент никто не вписывает: доля — деньги участника в проданном товаре к
всем деньгам в проданном товаре, а делится чистая прибыль месяца — после
себестоимости, расходов цеха и налога.
"""
from datetime import date
from decimal import Decimal

from finance.models import ExpenseKind, Participant
from finance.reports.balance import balance
from finance.reports.investors import investor_totals, profit_split
from finance.reports.pnl import pnl
from warehouse.models import Supply
from warehouse.tests_recheck_stock import SUPPLIES
from warehouse.tests_v3_stakes import StakesBase

D = Decimal
OCT = (date(2026, 10, 1), date(2026, 10, 31))


class NetProfitTests(StakesBase):
    def setUp(self):
        super().setUp()
        r = self.client.post("/api/finance/participants/", {"name": "Ош Принт"}, format="json")
        self.assertEqual((r.status_code, r.data["profit_base"], r.data["payout"]), (201, "NET", "MONTH"))
        self.osh = r.data["id"]

    def rent(self, amount, day="2026-10-06"):
        kind = ExpenseKind.objects.filter(role=ExpenseKind.Role.OPEX, block="VARIABLE").first()
        r = self.client.post("/api/finance/expense-entries/", {
            "kind": kind.pk, "amount": str(amount), "spent_at": day, "account": "CASH", "confirm_negative": True}, format="json")
        self.assertEqual(r.status_code, 201, r.data)

    def lot(self, number, sheets, cost, his, day="2026-10-01", who=None):
        return self.supply(number, day, [self.sheet_line(sheets, cost)],
                           stakes=[{"participant": who or self.osh, "amount": str(his)}] if his else [])

    def total(self, pid=None, upto=date(2026, 10, 10)):
        return next(t for t in investor_totals(upto) if t["participant"].pk == (pid or self.osh))

    def test_equal_money_is_fifty_fifty(self):
        self.lot("А-1", 10, 10000, 5000)
        self.sell(10)                                # 10 листов × 2 100 = 21 000
        self.rent(3000)
        net = pnl(*OCT)["net_profit"]
        self.assertGreater(net, 0)
        self.assertLess(net, D("8000.01"))           # 21 000 − 10 000 − 3 000 − налог
        t = self.total()
        self.assertEqual((t["returned"], t["extra"]), (D("5000.00"), (net / 2).quantize(D("0.01"))))
        split = profit_split(*OCT)
        self.assertEqual([(r["name"], r["share"]) for r in split["rows"]], [("Ош Принт", D("50.0")), ("Собственник", D("50.0"))])
        self.assertEqual(sum(r["amount"] for r in split["rows"]), net)
        self.assertEqual(balance(date(2026, 10, 10))["gap_parts"], [])

    def test_one_net_profit_on_the_page(self):
        """«Главное» и раздел прибыли — одна цифра, и с арендой за весь месяц."""
        self.lot("А-1", 10, 10000, 5000)
        self.sell(10)
        rent = ExpenseKind.objects.filter(role=ExpenseKind.Role.OPEX, block="FIXED").first()
        r = self.client.post("/api/finance/expense-entries/", {
            "kind": rent.pk, "amount": "3100", "spent_at": "2026-10-06", "account": "CASH", "confirm_negative": True}, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        q = {"date_from": "2026-10-01", "date_to": "2026-10-31"}
        home = self.client.get("/api/finance/home/", q).data
        split = self.client.get("/api/finance/profit-split/", q).data
        self.assertEqual(split["net_profit"], home["net_profit"])
        self.assertEqual(split["rows"][0]["amount"], self.total()["extra"])

    def test_owner_goods_dilute_the_share(self):
        """Продали поровну его партию и партию собственника: у него четверть."""
        self.lot("А-1", 10, 10000, 5000)
        self.lot("А-2", 10, 10000, 0, day="2026-10-02")
        self.sell(20)
        net = pnl(*OCT)["net_profit"]
        self.assertEqual(self.total()["extra"], (net / 4).quantize(D("0.01")))
        self.assertEqual(profit_split(*OCT)["rows"][0]["share"], D("25.0"))

    def test_only_sold_goods_count(self):
        self.lot("А-1", 10, 10000, 0)
        self.lot("А-2", 10, 10000, 10000, day="2026-10-02")
        self.sell(10)                                # ушла только партия собственника
        t = self.total()
        self.assertEqual((t["invested"], t["returned"], t["extra"]), (D("10000.00"), 0, 0))

    def test_loss_gives_nothing_and_takes_nothing(self):
        self.lot("А-1", 10, 10000, 5000)
        self.sell(10)
        self.rent(50000)
        self.assertLess(pnl(*OCT)["net_profit"], 0)
        t = self.total()
        self.assertEqual((t["returned"], t["extra"]), (D("5000.00"), 0))
        self.assertEqual(profit_split(*OCT)["rows"][0]["amount"], 0)

    def test_client_return_takes_the_profit_back(self):
        self.lot("А-1", 10, 10000, 5000)
        sale = self.sell(10)
        self.assertGreater(self.total()["due"], 0)
        r = self.client.post(f"/api/sales/receipts/{sale['id']}/refund/", {}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(self.total()["due"], 0)

    def test_running_month_is_not_payable_yet(self):
        """Расходы месяца ещё придут — платить за него рано."""
        self.lot("А-1", 10, 10000, 5000, day="2026-09-01")
        self.sell(4, day="2026-09-10")
        september = self.total(upto=date(2026, 9, 30))["due"]
        self.sell(6)
        t = self.total()
        self.assertEqual(t["payable"], september)
        self.assertGreater(t["left"], t["payable"])

    def test_two_participants(self):
        doc = self.supply("А-1", "2026-10-01", [self.sheet_line(10, 10000)], stakes=[
            {"participant": self.osh, "amount": "5000"},
            {"participant": self.person("Второй", profit_base="NET", payout="MONTH"), "amount": "2000"}])
        self.sell(10)
        net = pnl(*OCT)["net_profit"]
        rows = {r["name"]: r for r in profit_split(*OCT)["rows"]}
        self.assertEqual([rows[n]["share"] for n in ("Ош Принт", "Второй", "Собственник")], [D("50.0"), D("20.0"), D("30.0")])
        self.assertEqual(rows["Второй"]["amount"], (net / 5).quantize(D("0.01")))
        card = self.client.get(f"{SUPPLIES}{doc['id']}/stakes/").data
        self.assertLessEqual(abs(sum(D(str(p["extra"])) for p in card["participants"]) - net), D("0.02"))

    def test_rights_and_empty_period(self):
        url = "/api/finance/profit-split/"
        self.assertEqual(self.client.get(url, {"date_from": "2026-01-01", "date_to": "2026-01-31"}).data["rows"][0]["amount"], 0)
        self.client.force_authenticate(self.keeper)
        self.assertEqual(self.client.get(url).status_code, 403)
        self.assertTrue(Participant.objects.filter(pk=self.osh).exists() and not Supply.objects.exists())
