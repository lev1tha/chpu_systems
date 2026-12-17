"""Финансы v3: Баланс, формы за период, «из чего сложилось», операции, дивиденды.

Золотой квартал (`tests_golden`) уже посчитан руками — на нём держатся два
правила новых экранов: Баланс сходится на любой день, а сумма операций под
каждой цифрой равна самой цифре.
"""
from datetime import date, datetime
from decimal import Decimal

from django.utils import timezone
from rest_framework.test import APITestCase

from accounts.models import User
from audit.models import AuditLog
from finance import tests_golden as golden
from finance.models import CashEntry, ExpenseEntry, ExpenseKind
from finance.reports.balance import available_profit, balance
from finance.reports.drill import drill
from finance.reports.statement import home, statement
from warehouse.tests_stock_on_date import freeze_now

D = Decimal
API = "/api/finance/"


def check_drills(test, d_from, d_to):
    """Каждая строка каждой формы раскладывается ровно в свою цифру."""
    seen = 0

    def check(report, line, amount, a, b, depth=0):
        nonlocal seen
        got = drill(report, line, a, b)
        label = f"{report}/{line} {a}…{b}"
        test.assertEqual(got["amount"], amount, label)
        test.assertTrue(got["exact"], f"{label}: {got['rows'][-3:]}")
        seen += 1
        if depth < 2:
            for row in got["rows"]:
                if row["drill"]:
                    n = row["drill"]
                    check(n["report"], n["line"], row["amount"], n.get("date_from", a), n.get("date_to", b), depth + 1)

    for report in ("pnl", "cash-flow"):
        for row in statement(report, d_from, d_to)["rows"]:
            check(report, row["key"], row["amount"], d_from, d_to)
    b = statement("balance", d_from, d_to)
    for part in ("assets", "liabilities", "equity"):
        for row in b[part]:
            check("balance", row["key"], row["amount"], d_from, d_to)
    for key in ("assets_total", "liabilities_total", "equity_total", "sources_total", "gap"):
        check("balance", key, b[key], d_from, d_to)
    return seen


class GoldenBalanceTests(golden.GoldenQuarter):
    """Квартал, посчитанный руками, с точки зрения Баланса."""

    def setUp(self):
        super().setUp()
        freeze_now(self, golden.noon(date(2026, 12, 31)))

    def value(self, b, key):
        return next((r["amount"] for part in ("assets", "liabilities", "equity") for r in b[part] if r["key"] == key), D("0"))

    def test_balance_by_hand_on_the_last_day(self):
        b = balance(date(2026, 12, 31))
        self.assertEqual(self.value(b, "cash"), D("4806.72"))
        # Станок 120 000 − 2 месяца по 2 000; компьютер списан целиком.
        self.assertEqual(self.value(b, "equipment"), D("116000"))
        self.assertEqual(self.value(b, "payables"), D("311.00"))
        self.assertEqual(self.value(b, "tax_payable"), D("1800.00"))
        self.assertEqual(self.value(b, "loans"), D("140000"))
        self.assertEqual(self.value(b, "client_money"), D("400"))
        self.assertEqual(self.value(b, "withdrawals"), D("-5000"))
        self.assertEqual(self.value(b, "other"), D("150"))
        self.assertEqual(self.value(b, "owner_in"), D("50000"))
        # ОПиУ квартала и сентябрьская коммуналка.
        self.assertEqual(self.value(b, "retained"), D("-83685.59"))

    def test_only_the_stock_without_intake_is_unbalanced(self):
        """«Табличка» заведена остатком 1000 шт. без прихода — ровно её
        Баланс и показывает расхождением, на каждый день."""
        for day in (date(2026, 10, 7), date(2026, 10, 31), date(2026, 11, 15), date(2026, 11, 30),
                    date(2026, 12, 4), date(2026, 12, 31)):
            b = balance(day)
            parts = {g["key"]: g["amount"] for g in b["gap_parts"]}
            self.assertEqual(set(parts) - {"stock_gap"}, set(), day)
            self.assertEqual(b["gap"], parts.get("stock_gap", D("0")), day)
            self.assertEqual(b["assets_total"] - b["sources_total"], b["gap"], day)

    def test_every_figure_unfolds_into_itself(self):
        for period in (golden.OCT, golden.NOV, golden.DEC, golden.QUARTER, (date(2026, 11, 10), date(2026, 11, 20))):
            self.assertGreater(check_drills(self, *period), 30)

    def test_home_is_the_same_numbers(self):
        h = home(*golden.DEC)
        self.assertEqual((h["revenue"], h["net_profit"], h["cash"]), (D("45000"), D("-31292.75"), D("4806.72")))
        self.assertEqual(h["cash_opening"] + h["cash_change"], h["cash_closing"])
        self.assertEqual(h["spent_total"], sum(r["amount"] for r in h["spent"]))
        self.assertEqual(h["available"]["available"], D("0"))


class OperationsTests(APITestCase):
    def setUp(self):
        freeze_now(self, timezone.make_aware(datetime(2026, 12, 14, 12, 0)))
        self.admin = User.objects.create_user(username="v3_admin", password="x", role=User.Role.ADMIN)
        self.client.force_authenticate(self.admin)
        self.cash("OPENING", "IN", "100000")

    def cash(self, article, kind, amount, expect=None, **extra):
        body = {"account": "CASH", "kind": kind, "article": article, "amount": amount,
                "happened_on": "2026-12-10", **extra}
        r = self.client.post(f"{API}cash/", body, format="json")
        self.assertEqual(r.status_code, expect or 201, r.data)
        return r.data

    def earn(self, amount):
        """Прибыль без склада: излишек кассы — доход (D-5)."""
        self.cash("COUNT", "IN", amount)

    def test_dividends_never_exceed_the_profit(self):
        self.earn("5000")
        self.assertEqual(available_profit()["available"], D("5000"))
        r = self.cash("DIVIDEND", "OUT", "5000.01", expect=400)
        self.assertEqual(D(str(r["available"][0] if isinstance(r["available"], list) else r["available"])), D("5000"))
        row = self.cash("DIVIDEND", "OUT", "3000", counterparty="Учредитель",
                        period_from="2026-12-01", period_to="2026-12-31")
        self.assertEqual(available_profit()["available"], D("2000"))
        # Правка своей же записи: предел — с учётом её суммы.
        ok = self.client.patch(f"{API}cash/{row['id']}/", {"amount": "5000"}, format="json")
        self.assertEqual(ok.status_code, 200, ok.data)
        bad = self.client.patch(f"{API}cash/{row['id']}/", {"amount": "5001"}, format="json")
        self.assertEqual(bad.status_code, 400)

    def test_withdrawal_is_allowed_without_profit(self):
        self.cash("DIVIDEND", "OUT", "1", expect=400)
        self.cash("OWNER_OUT", "OUT", "40000")
        b = balance()
        self.assertTrue(b["balanced"])
        self.assertEqual({r["key"]: r["amount"] for r in b["equity"]}["withdrawals"], D("-40000"))

    def test_neither_touches_the_profit(self):
        self.earn("5000")
        before = statement("pnl", date(2026, 12, 1), date(2026, 12, 31))["rows"][-1]["amount"]
        self.cash("DIVIDEND", "OUT", "1000")
        self.cash("OWNER_OUT", "OUT", "1000")
        after = statement("pnl", date(2026, 12, 1), date(2026, 12, 31))["rows"][-1]["amount"]
        self.assertEqual(before, after)
        keys = {r["key"]: r["label"] for r in statement("cash-flow", date(2026, 12, 1), date(2026, 12, 31))["rows"]}
        self.assertLessEqual({"financing:dividends", "financing:owner_out"}, set(keys), keys)

    def test_dividend_direction_and_period(self):
        self.earn("5000")
        self.cash("DIVIDEND", "IN", "100", expect=400)
        self.cash("DIVIDEND", "OUT", "100", expect=400, period_from="2026-12-31", period_to="2026-12-01")

    def test_one_journal_of_everything_typed_by_hand(self):
        self.earn("5000")
        self.cash("DIVIDEND", "OUT", "1000", counterparty="Учредитель")
        self.cash("LOAN_IN", "IN", "20000", counterparty="Банк")
        rent = ExpenseKind.objects.get(code="RENT")
        tool = ExpenseKind.objects.get(code="EQUIPMENT")
        for kind, amount in ((rent, "7000"), (tool, "30000")):
            r = self.client.post(f"{API}expense-entries/", {
                "kind": kind.id, "amount": amount, "spent_at": "2026-12-11", "account": "CASH"}, format="json")
            self.assertEqual(r.status_code, 201, r.data)
        period = {"date_from": "2026-12-01", "date_to": "2026-12-31"}
        rows = self.client.get(f"{API}operations/", period).data["rows"]
        self.assertEqual(sorted(r["type"] for r in rows), ["DIVIDEND", "EXPENSE", "INVESTMENT", "LOAN_IN"])
        only = self.client.get(f"{API}operations/", {**period, "type": "EXPENSE,DIVIDEND"}).data["rows"]
        self.assertEqual(sorted(r["type"] for r in only), ["DIVIDEND", "EXPENSE"])
        by_kind = self.client.get(f"{API}operations/", {**period, "kind": rent.id}).data["rows"]
        self.assertEqual([r["label"] for r in by_kind], [rent.name])
        found = self.client.get(f"{API}operations/", {**period, "search": "Учред"}).data["rows"]
        self.assertEqual(len(found), 1)

    def test_equipment_bought_before_the_system(self):
        """Станок до начала учёта: актив и вклад владельца, без кассы и долга."""
        kind = ExpenseKind.objects.get(code="EQUIPMENT")
        r = self.client.post(f"{API}expense-entries/", {
            "kind": kind.id, "name": "Станок", "amount": "600000", "spent_at": "2026-12-01",
            "is_opening": True, "useful_life_months": 60}, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        self.assertTrue(ExpenseEntry.objects.get().is_cashless)
        self.assertEqual(CashEntry.balance(), D("100000"))
        b = balance()
        self.assertTrue(b["balanced"], b["gap_parts"])
        self.assertEqual({x["key"]: x["amount"] for x in b["equity"]}["owner_in"], D("700000"))
        self.assertNotIn("equipment_debt", {x["key"] for x in b["liabilities"]})
        rent = ExpenseKind.objects.get(code="RENT")
        bad = self.client.post(f"{API}expense-entries/", {
            "kind": rent.id, "amount": "100", "spent_at": "2026-12-01", "is_opening": True}, format="json")
        self.assertEqual(bad.status_code, 400)

    def test_instalment_machine_is_a_debt(self):
        kind = ExpenseKind.objects.get(code="EQUIPMENT")
        card = self.client.post(f"{API}expense-entries/", {
            "kind": kind.id, "name": "Лазер", "amount": "90000", "spent_at": "2026-12-01", "is_cashless": True,
        }, format="json").data
        r = self.client.post(f"{API}expense-entries/", {
            "kind": kind.id, "asset": card["id"], "amount": "30000", "spent_at": "2026-12-05", "account": "CASH",
        }, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        b = balance()
        self.assertTrue(b["balanced"], b["gap_parts"])
        self.assertEqual({x["key"]: x["amount"] for x in b["liabilities"]}["equipment_debt"], D("60000"))
        check_drills(self, date(2026, 12, 1), date(2026, 12, 31))

    def test_endpoints_and_rights(self):
        paths = ("home/", "statement/?report=pnl", "statement/?report=cash-flow", "statement/?report=balance",
                 "drill/?report=balance&line=cash", "operations/", "available-profit/", "participants/")
        acc = User.objects.create_user(username="v3_acc", password="x", role=User.Role.ACCOUNTANT)
        keeper = User.objects.create_user(username="v3_keep", password="x", role=User.Role.STOREKEEPER)
        for user, code in ((self.admin, 200), (acc, 200), (keeper, 403)):
            self.client.force_authenticate(user)
            for path in paths:
                self.assertEqual(self.client.get(f"{API}{path}").status_code, code, (user.username, path))
        self.client.force_authenticate(acc)
        self.assertEqual(self.client.post(f"{API}participants/", {"name": "X"}, format="json").status_code, 403)
        self.client.force_authenticate(self.admin)
        self.assertEqual(self.client.get(f"{API}drill/?report=pnl&line=nope").status_code, 404)
        self.assertEqual(self.client.get(f"{API}drill/?report=cash-flow&line=nope").status_code, 404)
        self.assertEqual(self.client.get(f"{API}statement/?report=zzz").status_code, 400)
        self.assertEqual(self.client.get(f"{API}home/?date_from=2026-12-31&date_to=2026-12-01").status_code, 400)
        self.assertEqual(self.client.get(f"{API}home/?date_from=abc").status_code, 400)
        self.assertFalse(AuditLog.objects.filter(action__icontains="Участник").exists())
