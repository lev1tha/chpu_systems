"""Финансы v3, Ф-2: чьи деньги в приходе и расчёт с инвестором.

Доля не закреплена за инвестором — её дают деньги, вложенные в накладную.
Цифры вариантов и FIFO-примера — из документа, который утвердил заказчик
(`docs/FINANCE_V3.md`, Ф-2).
"""
from datetime import date
from decimal import Decimal

from audit.models import AuditLog
from finance.models import CashEntry, Participant
from finance.reports.balance import available_profit, balance
from finance.reports.investors import entitle, investor_totals, settlements
from finance.tests_v3_reports import check_drills
from sales.models import TransactionItem
from warehouse.models import Supply, SupplyStake
from warehouse.tests_recheck_stock import SUPPLIES
from warehouse.tests_v3_cargo import OCT, CargoBase

D = Decimal


class AgreedVariantsTests(CargoBase):
    """Таблица вариантов: выручка 39 800, себестоимость 28 400, вложено
    105 600 из 132 000, один полный месяц."""

    def due(self, months=0, **rule):
        person = Participant(name="И", **rule)
        capital = D("105600")
        guarantee = capital * person.guarantee_percent / 100 * months
        return entitle(person, capital=capital, total_cost=D("132000"),
                       segments=[(D("0.8"), D("39800"), D("28400"))], guarantee=guarantee)["due"]

    def test_every_variant(self):
        first = Participant.ReturnOrder.CAPITAL_FIRST
        self.assertEqual(self.due(), D("31840.00"))
        self.assertEqual(self.due(return_order=first), D("39800.00"))
        self.assertEqual(self.due(1, profit_percent=D("0"), guarantee_percent=D("3")), D("25888.00"))
        self.assertEqual(self.due(1, guarantee_percent=D("2")), D("32262.40"))
        self.assertEqual(self.due(profit_percent=D("50")), D("28420.00"))
        self.assertEqual(self.due(commission_percent=D("20")), D("25472.00"))


class StakesBase(CargoBase):
    def setUp(self):
        super().setUp()
        self.m.piece_price = D("2100")
        self.m.save()
        self.ann = self.person("Инвестор А")

    def person(self, name, **rule):
        r = self.client.post("/api/finance/participants/", {"name": name, "profit_base": "SALE", "payout": "SALE", **rule}, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        return r.data["id"]

    def stakes(self, doc, items, expect=200):
        r = self.client.post(f"{SUPPLIES}{doc['id']}/stakes/", {"stakes": items}, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def card(self, pid=None):
        return self.client.get(f"/api/finance/participants/{pid or self.ann}/").data

    def pay(self, amount, expect=201, **extra):
        r = self.client.post("/api/finance/cash/", {
            "account": "CASH", "kind": "OUT", "article": "INVESTOR_OUT", "amount": str(amount),
            "participant": self.ann, "happened_on": "2026-10-10", "confirm_negative": True, **extra}, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data


class FloatingShareTests(StakesBase):
    def two_lots(self):
        self.a = self.supply("А-298", "2026-10-01", [self.sheet_line(17, 24820)],
                             stakes=[{"participant": self.ann, "amount": "12410"}])
        self.b = self.supply("А-312", "2026-10-02", [self.sheet_line(100, 140000)],
                             cargo={"amount": "14000"}, stakes=[{"participant": self.ann, "amount": "123200"}])

    def test_sale_is_split_by_the_shares_of_each_lot(self):
        self.two_lots()
        self.sell(20, "2026-10-05")
        rows = {s["supply"].number: {r["participant"].name: r["due"] for r in s["participants"]} for s in settlements()}
        self.assertEqual(rows["А-298"], {"Инвестор А": D("17850.00"), "Собственник": D("17850.00")})
        self.assertEqual(rows["А-312"], {"Инвестор А": D("5040.00"), "Собственник": D("1260.00")})
        totals = self.card()["totals"]
        self.assertEqual((totals["due"], totals["left"]), (D("22890.00"), D("22890.00")))
        self.assertWhole()

    def test_percent_comes_from_the_money(self):
        self.two_lots()
        got = {s["name"]: (s["amount"], s["percent"]) for s in self.client.get(f"{SUPPLIES}{self.b['id']}/").data["stakes"]}
        self.assertEqual(got, {"Инвестор А": (D("123200.00"), D("80.0")), "Собственник": (D("30800.00"), D("20.0"))})

    def test_client_return_takes_the_accrual_back(self):
        self.two_lots()
        sale = self.sell(20, "2026-10-05")
        self.assertEqual(self.card()["totals"]["due"], D("22890.00"))
        item = TransactionItem.objects.get()
        r = self.client.post(f"/api/sales/receipts/{sale['id']}/refund/",
                             {"quantities": [{"id": item.pk, "quantity": "10"}]}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(sum(s["revenue"] for s in settlements()), D("21000.00"))
        r = self.client.post(f"/api/sales/receipts/{sale['id']}/refund/", {}, format="json")
        self.assertEqual(r.status_code, 200, r.data)
        self.assertEqual(self.card()["totals"]["due"], D("0.00"))
        self.assertWhole()

    def test_one_line_belongs_to_the_owner(self):
        """80/20 на накладную и строка целиком собственника."""
        doc = self.supply("Н-1", "2026-10-01", [self.sheet_line(10, 10000), self.sheet_line(5, 5000)])
        line = doc["lines"][1]["id"]
        owner = Participant.owner().pk
        data = self.stakes(doc, [{"participant": self.ann, "amount": "8000"},
                                 {"participant": owner, "amount": "5000", "line": line}])
        own = [s for s in data["stakes"] if s["line"] == line]
        self.assertEqual([(s["name"], s["percent"]) for s in own], [("Собственник", D("100.0"))])
        got = self.client.get(f"{SUPPLIES}{doc['id']}/stakes/").data
        self.assertEqual({r["name"]: r["invested"] for r in got["participants"]},
                         {"Инвестор А": D("8000.00"), "Собственник": D("7000.00")})

    def test_late_cargo_keeps_the_percent(self):
        doc = self.supply("Н-1", "2026-10-01", [self.sheet_line(10, 10000)],
                          stakes=[{"participant": self.ann, "amount": "8000"}])
        self.cargo(doc["id"], 1000, received_on="2026-10-03")
        s = settlements()[0]
        self.assertEqual({r["participant"].name: r["invested"] for r in s["participants"]},
                         {"Инвестор А": D("8800.00"), "Собственник": D("2200.00")})

    def test_replacing_and_clearing(self):
        doc = self.supply("Н-1", "2026-10-01", [self.sheet_line(10, 10000)],
                          stakes=[{"participant": self.ann, "amount": "8000"}])
        self.stakes(doc, [{"participant": self.ann, "amount": "3000"}])
        self.assertEqual(SupplyStake.objects.get(participant_id=self.ann).amount, D("3000"))
        self.assertIn("Инвестор А 3000", AuditLog.objects.filter(action__icontains="Доли").order_by("-id")[0].action)
        self.stakes(doc, [])
        self.assertFalse(SupplyStake.objects.exists())

    def test_bad_stakes_are_refused(self):
        doc = self.supply("Н-1", "2026-10-01", [self.sheet_line(10, 10000)])
        other = self.supply("Н-2", "2026-10-01", [self.sheet_line(1, 1000)])
        half = self.person("Инвестор Б", profit_percent="60")
        most = self.person("Инвестор В", profit_percent="50")
        for items in (
            [{"participant": self.ann, "amount": "10001"}], [{"participant": self.ann, "amount": "-1"}],
            [{"participant": self.ann, "amount": "x"}], [{"participant": 9999, "amount": "1"}], [{"amount": "1"}],
            [{"participant": self.ann, "amount": "1"}] * 2,
            [{"participant": self.ann, "amount": "1", "line": other["lines"][0]["id"]}],
            [{"participant": self.ann, "amount": "1", "line": "abc"}],
            [{"participant": half, "amount": "10"}, {"participant": most, "amount": "10"}],
            [{"participant": self.ann, "amount": "1", "deposit_account": "CARD"}],
        ):
            self.assertTrue(self.stakes(doc, items, expect=400)["detail"], items)
        self.assertFalse(SupplyStake.objects.exists())


class InvestorMoneyTests(StakesBase):
    def setUp(self):
        super().setUp()
        self.doc = self.supply(
            "Н-1", "2026-10-01", [self.sheet_line(10, 10000)],
            stakes=[{"participant": self.ann, "amount": "8000", "deposit_account": "BANK"}])

    def debt(self):
        return {r["key"]: r["amount"] for r in balance()["liabilities"]}.get("investors", D("0"))

    def test_deposit_sale_payout_in_the_balance(self):
        self.assertEqual(CashEntry.balance("BANK"), D("8000"))
        self.assertEqual(self.debt(), D("8000"))
        self.sell(5, "2026-10-05")                   # выручка 10 500, прибыль 5 500
        totals = self.card()["totals"]
        self.assertEqual((totals["returned"], totals["extra"], totals["due"]),
                         (D("4000.00"), D("4400.00"), D("8400.00")))
        self.assertEqual(self.debt(), D("12400.00"))
        self.pay(8400)
        self.assertEqual(self.debt(), D("4000.00"))   # осталось вложенное в непроданных 5 листах
        self.assertEqual(self.card()["totals"]["left"], D("0.00"))
        self.assertWhole()

    def test_investor_share_is_not_available_for_dividends(self):
        self.sell(5, "2026-10-05")
        got = available_profit()
        self.assertEqual(got["investor_profit"], D("4400.00"))
        self.assertEqual(got["retained"], got["net_profit"] - D("4400.00"))

    def test_overpay_needs_a_confirmation(self):
        self.sell(1, "2026-10-05")                   # к выплате 1 680
        r = self.pay(2000, expect=400)
        self.assertIn("confirm_overpay", r)
        self.pay(2000, confirm_overpay=True)
        self.assertEqual(self.card()["totals"]["left"], D("-320.00"))
        self.assertWhole()

    def test_payout_needs_an_investor(self):
        self.pay(1, expect=400, participant=None)
        self.pay(1, expect=400, participant=Participant.owner().pk)

    def test_payout_schedule(self):
        Participant.objects.filter(pk=self.ann).update(payout=Participant.Payout.END)
        self.sell(5, "2026-10-05")
        row = next(t for t in investor_totals() if t["participant"].pk == self.ann)
        self.assertEqual((row["left"], row["payable"]), (D("8400.00"), D("0.00")))
        self.sell(5, "2026-10-06")
        row = next(t for t in investor_totals() if t["participant"].pk == self.ann)
        self.assertEqual(row["payable"], D("16800.00"))
        Participant.objects.filter(pk=self.ann).update(payout=Participant.Payout.MONTH)
        row = next(t for t in investor_totals() if t["participant"].pk == self.ann)
        self.assertEqual(row["payable"], D("0.00"))

    def test_participant_with_history_is_only_hidden(self):
        url = f"/api/finance/participants/{self.ann}/"
        self.assertEqual(self.client.delete(url).status_code, 400)
        self.assertEqual(self.client.patch(url, {"is_archived": True}, format="json").status_code, 200)
        self.assertEqual(self.client.patch(url, {"profit_percent": "101"}, format="json").status_code, 400)
        free = self.person("Без истории")
        self.assertEqual(self.client.delete(f"/api/finance/participants/{free}/").status_code, 204)

    def test_cancelling_a_supply_with_stakes(self):
        self.assertEqual(self.client.delete(f"{SUPPLIES}{self.doc['id']}/").status_code, 204)
        self.assertFalse(Supply.objects.exists() or SupplyStake.objects.exists())
        self.assertEqual(self.debt(), D("8000"))      # взнос инвестора остался нашим долгом
        self.assertWhole()

    def test_numbers_unfold(self):
        self.sell(5, "2026-10-05")
        self.pay(1000)
        check_drills(self, date(2026, 10, 1), OCT[1])
