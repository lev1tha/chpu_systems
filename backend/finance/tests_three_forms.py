"""Три формы — одни и те же операции (D-243…D-247).

Аванс — деньги, но не выручка; станок — деньги, ставшие активом; займы и
полученные дивиденды — финансовая деятельность; остаток на начало вписывают
один раз, дальше он переходит сам. После каждой операции Баланс сходится, а
сверка «прибыль → деньги» объяснена целиком.
"""
from datetime import date
from importlib import import_module

from django.apps import apps

from audit.models import AuditLog
from clients.advances import accept_advance, revert_advance, take_advance
from clients.models import ClientAdvance
from clients.testkit import D, ShopCase
from finance.models import CashEntry, ExpenseKind, PeriodLock
from finance.reports.balance import balance
from finance.reports.bridge import bridge
from finance.reports.cashflow import cash_flow_year
from finance.reports.pnl import pnl
from finance.reports.statement import statement
from finance.tests_v3_reports import check_drills
from finance.tests_golden import noon
from warehouse.tests_stock_on_date import freeze_now

API = "/api/finance/"
OCT = (date(2026, 10, 1), date(2026, 10, 31))
NOV = (date(2026, 11, 1), date(2026, 11, 30))
DEC = (date(2026, 12, 1), date(2026, 12, 31))


class FormsCase(ShopCase):
    def setUp(self):
        super().setUp()
        freeze_now(self, noon(date(2026, 12, 14)))

    def cash(self, article, kind, amount, day, expect=201, **extra):
        r = self.client.post(f"{API}cash/", {
            "account": "BANK", "kind": kind, "article": article, "amount": amount, "happened_on": str(day),
            "confirm_negative": True, **extra}, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def spend(self, code, amount, day, **extra):
        r = self.client.post(f"{API}expense-entries/", {
            "kind": ExpenseKind.objects.get(code=code).id, "amount": amount, "spent_at": str(day),
            "account": "BANK", "confirm_negative": True, **extra}, format="json")
        self.assertEqual(r.status_code, 201, r.data)
        return r.data

    def rows(self, report, period):
        data = statement(report, *period)
        parts = ("assets", "liabilities", "equity") if report == "balance" else ("rows",)
        return {r["key"]: r for part in parts for r in data[part]}

    def assertLinked(self, *periods):
        """Все три формы согласны: поток складывается, сверка без остатка,
        под каждой цифрой — её операции, остатки переходят."""
        for period in periods:
            f = statement("cash-flow", *period)["formula"]
            self.assertEqual(f["net"], f["operating"] - f["investing"] + f["financing"], period)
            self.assertEqual(f["closing"], f["opening"] + f["net"] + f["outside"], period)
            self.assertEqual(bridge(*period)["unexplained"], D("0"), period)
            check_drills(self, *period)
            parts = {g["key"] for g in balance(min(period[1], date(2026, 12, 14)))["gap_parts"]}
            self.assertLessEqual(parts, {"stock_gap"}, period)      # «монета» заведена без прихода


class AdvanceTests(FormsCase):
    def test_advance_is_its_own_cash_line_and_a_debt_until_the_order(self):
        accept_advance(self.agency, D("50000"), method="MBANK", paid_on=date(2026, 11, 5), user=self.admin)
        self.assertEqual(pnl(*NOV)["revenue"], D("0"))
        self.assertEqual(pnl(*NOV)["net_profit"], D("0"))
        cash = self.rows("cash-flow", NOV)
        self.assertEqual(cash["operating:client_advances"]["amount"], D("50000"))
        self.assertNotIn("operating:clients", cash)
        bal = self.rows("balance", NOV)
        self.assertEqual(bal["cash"]["change"], D("50000"))
        self.assertEqual(bal["client_money"]["change"], D("50000"))

        # Заказ оплачен авансом: теперь это выручка, а денег не прибавилось.
        sale = self.sale(30000, on=date(2026, 12, 3), paid=0)
        take_advance(self.agency, D("30000"), receipt=sale, user=self.admin, used_on=date(2026, 12, 3))
        sale.refresh_from_db()
        sale.amount_paid += D("30000")
        sale.change_applied += D("30000")
        sale.save()
        self.assertEqual(pnl(*DEC)["revenue"], D("30000"))
        self.assertEqual(statement("cash-flow", *DEC)["formula"]["net"], D("0"))
        self.assertEqual(self.rows("balance", DEC)["client_money"]["change"], D("-30000"))
        self.assertLinked(NOV, DEC)

    def test_prepaid_order_is_an_advance_until_it_is_revenue(self):
        sale = self.sale(9000, on=date(2026, 11, 2), paid=4000)
        CashEntry.objects.filter(receipt=sale).update(happened_on=date(2026, 11, 2))
        self.assertEqual(self.rows("cash-flow", NOV)["operating:clients"]["amount"], D("4000"))
        # Выручка признана позже денег — деньги того дня были авансом.
        type(sale).objects.filter(pk=sale.pk).update(revenue_recognized_at=noon(date(2026, 12, 1)))
        self.assertEqual(self.rows("cash-flow", NOV)["operating:client_advances"]["amount"], D("4000"))

    def test_cancelled_advance_leaves_nothing(self):
        adv = accept_advance(self.agency, D("700"), user=self.admin)
        revert_advance(adv, user=self.admin)
        f = statement("cash-flow", *DEC)["formula"]
        self.assertEqual((f["operating"], f["closing"]), (D("0"), D("0")))
        self.assertLinked(DEC)

    def test_advance_article_is_not_typed_by_hand(self):
        self.cash("ADVANCE", "IN", "100", "2026-12-01", expect=400)

    def test_migration_moves_old_advances_only(self):
        for _ in range(2):
            accept_advance(self.agency, D("500"), paid_on=date(2026, 11, 5), user=self.admin)
        self.sale(100, on=date(2026, 11, 5), paid=100)
        CashEntry.objects.filter(article="ADVANCE").update(article="SALE")
        migration = import_module("finance.migrations.0024_advance_article")
        migration.to_advance(apps, None)
        self.assertEqual(CashEntry.objects.filter(article="ADVANCE", amount=500).count(), 2)
        self.assertEqual(CashEntry.objects.get(article="SALE").amount, D("100"))
        self.assertEqual(ClientAdvance.objects.count(), 2)
        migration.back(apps, None)
        self.assertFalse(CashEntry.objects.filter(article="ADVANCE").exists())


class AssetAndFinancingTests(FormsCase):
    def test_machine_turns_money_into_an_asset(self):
        self.cash("DEPOSIT", "IN", "500000", "2026-11-01")
        before = balance(date(2026, 12, 14))["assets_total"]
        self.spend("EQUIPMENT", "200000", "2026-12-05", name="Фрезер")
        cash = self.rows("cash-flow", DEC)
        self.assertEqual(cash["section:investing"]["amount"], D("200000"))      # на экране — плюсом
        f = statement("cash-flow", *DEC)["formula"]
        self.assertEqual((f["opening"], f["net"], f["closing"]), (D("500000"), D("-200000"), D("300000")))
        bal = self.rows("balance", DEC)
        self.assertEqual((bal["cash"]["change"], bal["equipment"]["change"]), (D("-200000"), D("200000")))
        self.assertEqual(balance(date(2026, 12, 14))["assets_total"], before)   # имущество то же
        self.assertEqual(pnl(*DEC)["net_profit"], D("0"))
        year = {r["key"]: r for r in cash_flow_year(2026)["rows"]}
        self.assertEqual((year["section:investing"]["total"], year["net"]["total"]), (D("200000"), D("300000")))
        self.assertLinked(NOV, DEC)

    def test_loans_and_received_dividends_are_plus(self):
        self.cash("LOAN_IN", "IN", "100000", "2026-12-02", counterparty="Банк")
        self.cash("DIVIDEND_IN", "IN", "7000", "2026-12-03", counterparty="ОсОО Доля")
        self.cash("DIVIDEND_IN", "OUT", "1", "2026-12-03", expect=400)
        cash = self.rows("cash-flow", DEC)
        self.assertEqual(cash["financing:loan_in"]["amount"], D("100000"))
        self.assertEqual(cash["financing:dividends_in"]["amount"], D("7000"))
        self.assertEqual(cash["section:financing"]["amount"], D("107000"))
        # Займ — долг, а не доход; дивиденды — доход ниже операционной прибыли.
        p = self.rows("pnl", DEC)
        self.assertEqual((p["operating"]["amount"], p["dividends_in"]["amount"], p["net"]["amount"]),
                         (D("0"), D("7000"), D("7000")))
        bal = self.rows("balance", DEC)
        self.assertEqual((bal["loans"]["amount"], bal["retained"]["amount"]), (D("100000"), D("7000")))
        days = self.client.get(f"{API}daily/", {"year": 2026, "month": 12}).data
        self.assertEqual(D(str(days["totals"]["profit"])), D("7000"))
        self.assertLinked(DEC)

    def test_expense_lines_are_the_articles_of_the_pnl(self):
        rent = ExpenseKind.objects.get(code="RENT")
        # Аренда ноября оплачена в декабре: расход — ноябрём, деньги — декабрём.
        self.spend("RENT", "25000", "2026-12-04", period="2026-11-01")
        nov, dec = (self.rows("cash-flow", p)[f"operating:kind:{rent.id}"] for p in (NOV, DEC))
        self.assertEqual((nov["amount"], nov["pnl"]), (D("0"), D("-25000")))
        self.assertEqual((dec["amount"], dec["pnl"]), (D("-25000"), D("0")))
        self.assertEqual(self.rows("pnl", NOV)["opex"]["amount"],
                         self.rows("cash-flow", NOV)["operating:expenses"]["pnl"])
        self.assertEqual(self.rows("balance", NOV)["accrued"]["amount"], D("25000"))
        self.assertLinked(NOV, DEC)


class OpeningCashTests(FormsCase):
    def opening(self, accounts, period=NOV, expect=200):
        r = self.client.post(f"{API}opening-cash/?date_from={period[0]}&date_to={period[1]}",
                             {"accounts": accounts}, format="json")
        self.assertEqual(r.status_code, expect, r.data)
        return r.data

    def formula(self, period):
        return statement("cash-flow", *period)["formula"]

    def test_typed_once_then_carried_forward(self):
        info = self.opening({"CASH": "100 000", "BANK": "50000,50"})
        self.assertTrue(info["typed"])
        self.cash("LOAN_IN", "IN", "10000", "2026-11-10")
        self.assertEqual(self.formula(NOV)["opening"], D("150000.50"))
        self.assertEqual(self.formula(NOV)["outside"], D("0"))
        self.assertEqual(self.formula(NOV)["closing"], D("160000.50"))
        # Следующий период берёт остаток сам.
        self.assertEqual(self.formula(DEC)["opening"], D("160000.50"))
        got = self.client.get(f"{API}opening-cash/?date_from=2026-12-01&date_to=2026-12-31").data
        self.assertEqual((got["typed"], got["has_history"]), (False, True))
        # Это не прибыль и не поток, а капитал на старте.
        self.assertEqual(pnl(*NOV)["net_profit"], D("0"))
        self.assertEqual(self.rows("balance", NOV)["owner_in"]["amount"], D("150000.50"))
        self.assertTrue(AuditLog.objects.filter(action__startswith="Остаток на начало 01.11.2026").exists())
        self.assertLinked(NOV, DEC)

    def test_retyping_replaces_and_null_returns_the_carry(self):
        self.cash("LOAN_IN", "IN", "30000", "2026-10-10")
        self.opening({"BANK": "25000"})
        self.opening({"BANK": "40000"})
        entry = CashEntry.objects.get(article="OPENING")
        self.assertEqual((entry.kind, entry.amount, entry.happened_on), ("IN", D("10000"), date(2026, 10, 31)))
        self.assertEqual(self.formula(OCT)["closing"], self.formula(NOV)["opening"])
        self.opening({"BANK": None})
        self.assertEqual(self.formula(NOV)["opening"], D("30000"))
        self.assertFalse(CashEntry.objects.filter(article="OPENING").exists())

    def test_balance_already_entered_inside_the_period_is_not_doubled(self):
        self.cash("OPENING", "IN", "65934", "2026-11-03")
        self.opening({"BANK": "65934"})
        f = self.formula(NOV)
        self.assertEqual((f["opening"], f["outside"], f["closing"]), (D("65934"), D("0"), D("65934")))

    def test_refusals(self):
        self.opening({"CASH": "-1"}, expect=400)
        self.opening({"CASH": "много"}, expect=400)
        self.opening({}, expect=400)
        self.opening({"SAFE": "1"}, expect=400)
        self.opening({"CASH": "1"}, period=(date(2027, 1, 1), date(2027, 1, 31)), expect=400)
        PeriodLock.objects.update_or_create(pk=1, defaults={"closed_through": date(2026, 10, 31)})
        self.opening({"CASH": "1"}, expect=400)
        self.client.force_authenticate(self.acc)
        self.opening({"CASH": "1"}, period=DEC, expect=403)
        self.assertFalse(CashEntry.objects.exists())
