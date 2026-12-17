"""Эндпоинты Финансов v3: «Главное», формы за период, «из чего сложилось»,
журнал операций, участники закупок."""
from __future__ import annotations

from decimal import Decimal

from django.db.models import Q
from django.utils import timezone
from rest_framework import status, viewsets
from rest_framework.response import Response
from rest_framework.views import APIView

from accounts.permissions import IsAdminOrAccountantRead

from . import auditing
from .models import CashEntry, ExpenseEntry, ExpenseKind, Participant
from .periods import month_end, month_start
from .serializers import ParticipantSerializer

ZERO = Decimal("0")


class BadPeriod(Exception):
    pass


def _period(request):
    """?date_from=&date_to= → границы; по умолчанию — текущий месяц."""
    from .views import _parse_date

    raw = [request.query_params.get(k) for k in ("date_from", "date_to")]
    d_from, d_to = (_parse_date(r) for r in raw)
    if any(r and d is None for r, d in zip(raw, (d_from, d_to))):
        raise BadPeriod("Некорректная дата.")
    d_from = d_from or month_start(d_to or timezone.localdate())
    d_to = d_to or month_end(d_from)
    if d_from > d_to:
        raise BadPeriod("Начало периода позже конца.")
    return d_from, d_to


class _PeriodView(APIView):
    permission_classes = [IsAdminOrAccountantRead]

    def build(self, request, d_from, d_to):
        raise NotImplementedError

    def get(self, request):
        try:
            return self.build(request, *_period(request))
        except BadPeriod as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)


class HomeView(_PeriodView):
    """GET /api/finance/home/?date_from=&date_to= — «Главное»."""

    def build(self, request, d_from, d_to):
        from .reports.statement import home

        return Response(home(d_from, d_to))


class SalesPulseView(APIView):
    """GET /api/finance/sales-pulse/ — идут ли продажи: последняя, сегодня,
    вчера, неделя, месяц и по дням (D-257)."""

    permission_classes = [IsAdminOrAccountantRead]

    def get(self, request):
        from sales.reporting import pulse

        return Response(pulse())


class StatementView(_PeriodView):
    """GET /api/finance/statement/?report=pnl|cash-flow|balance&date_from=&date_to="""

    def build(self, request, d_from, d_to):
        from .reports.statement import statement

        report = request.query_params.get("report") or "pnl"
        if report not in ("pnl", "cash-flow", "balance"):
            return Response({"detail": "Нет такого отчёта."}, status=status.HTTP_400_BAD_REQUEST)
        return Response(statement(report, d_from, d_to))


class BillsView(_PeriodView):
    """GET /api/finance/bills/?date_from=&date_to= — счета поставщиков: что
    оплачено, что нет, приехал ли товар."""

    def build(self, request, d_from, d_to):
        from warehouse.invoices import bills

        return Response(bills(d_from, d_to))


class ProfitSplitView(_PeriodView):
    """GET /api/finance/profit-split/?date_from=&date_to= — чистая прибыль по участникам."""

    def build(self, request, d_from, d_to):
        from .reports.investors import profit_split

        return Response(profit_split(d_from, d_to))


class DrillView(_PeriodView):
    """GET /api/finance/drill/?report=&line=&date_from=&date_to= — операции под
    цифрой отчёта. Их сумма равна самой цифре."""

    def build(self, request, d_from, d_to):
        from .reports.drill import UnknownLine, drill

        try:
            return Response(drill(
                request.query_params.get("report") or "pnl", request.query_params.get("line") or "", d_from, d_to))
        except UnknownLine:
            return Response({"detail": "Нет такой строки в отчёте."}, status=status.HTTP_404_NOT_FOUND)


class OpeningCashView(APIView):
    """GET/POST /api/finance/opening-cash/?date_from=&date_to= — остаток денег на
    начало периода. POST {accounts: {CASH: "100000", BANK: null}}: число —
    вписать, null — снова переносить с прошлого периода."""

    permission_classes = [IsAdminOrAccountantRead]

    def get(self, request):
        from .opening_cash import opening_info

        try:
            return Response(opening_info(*_period(request)))
        except BadPeriod as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)

    def post(self, request):
        from .opening_cash import OpeningRejected, set_opening

        accounts = request.data.get("accounts")
        try:
            return Response(set_opening(
                *_period(request), accounts if isinstance(accounts, dict) else {}, user=request.user))
        except (BadPeriod, OpeningRejected) as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)


class AvailableProfitView(APIView):
    """GET /api/finance/available-profit/ — сколько можно распределить."""

    permission_classes = [IsAdminOrAccountantRead]

    def get(self, request):
        from .reports.balance import available_profit

        return Response(available_profit())


A = CashEntry.Article
OPERATION_TYPES = {
    A.ADVANCE: "ADVANCE", A.DIVIDEND_IN: "DIVIDEND_IN",
    A.DIVIDEND: "DIVIDEND", A.OWNER_OUT: "WITHDRAWAL", A.DEPOSIT: "OWNER_IN",
    A.LOAN_IN: "LOAN_IN", A.LOAN_OUT: "LOAN_OUT",
    A.INVESTOR_IN: "INVESTOR_IN", A.INVESTOR_OUT: "INVESTOR_OUT",
}


class OperationsView(_PeriodView):
    """GET /api/finance/operations/?date_from=&date_to=&type=&kind=&search=

    Один журнал всего, что вносят руками: расходы, инвестиции, дивиденды,
    изъятия, вложения, займы, авансы, расчёты с инвесторами. Оплаты клиентов и
    поставщиков — в «Кассе» и «Накладных». `type` — через запятую."""

    def build(self, request, d_from, d_to):
        q = request.query_params
        types = {t for t in (q.get("type") or "").split(",") if t}
        search = (q.get("search") or "").strip()
        kind = q.get("kind")
        rows = []
        if not types or types & {"EXPENSE", "INVESTMENT"}:
            # Начисления по ведомости — в «Зарплатах»; карточка актива без
            # денег здесь есть: её внесли руками и правят отсюда же.
            qs = ExpenseEntry.objects.filter(
                spent_at__gte=d_from, spent_at__lte=d_to, payroll_accrual__isnull=True,
            ).select_related("kind", "created_by")
            if kind and kind.isdigit():
                qs = qs.filter(kind_id=int(kind))
            if search:
                qs = qs.filter(Q(name__icontains=search) | Q(note__icontains=search) | Q(kind__name__icontains=search))
            for e in qs:
                type_ = "INVESTMENT" if e.kind.role == ExpenseKind.Role.CAPEX else "EXPENSE"
                if types and type_ not in types:
                    continue
                rows.append({
                    "key": f"expense-{e.pk}", "source": "expense", "id": e.pk, "type": type_,
                    "date": e.spent_at, "created_at": e.created_at, "kind": e.kind_id, "label": e.kind.name,
                    "name": e.name, "note": e.note,
                    "account": "" if e.is_cashless else e.account, "who": e.created_by.username if e.created_by_id else "",
                    "amount": -e.amount, "cashless": e.is_cashless, "period": e.period,
                    "useful_life_months": e.useful_life_months, "is_opening": e.is_opening, "asset": e.asset_id,
                })
        articles = [a for a, t in OPERATION_TYPES.items() if not types or t in types]
        if articles and not kind:
            qs = CashEntry.objects.filter(
                article__in=articles, happened_on__gte=d_from, happened_on__lte=d_to,
            ).select_related("created_by", "participant")
            if search:
                qs = qs.filter(Q(note__icontains=search) | Q(counterparty__icontains=search)
                               | Q(participant__name__icontains=search))
            for e in qs:
                rows.append({
                    "key": f"cash-{e.pk}", "source": "cash", "id": e.pk, "type": OPERATION_TYPES[e.article],
                    "date": e.happened_on, "created_at": e.created_at, "kind": None,
                    "label": e.get_article_display(),
                    "name": e.participant.name if e.participant_id else e.counterparty, "note": e.note,
                    "account": e.account, "who": e.created_by.username if e.created_by_id else "",
                    "amount": e.signed_amount, "cashless": False,
                    "period_from": e.period_from, "period_to": e.period_to, "participant": e.participant_id,
                    "counterparty": e.counterparty, "is_auto": e.is_auto,
                })
        rows.sort(key=lambda r: (r["date"], r["created_at"]), reverse=True)
        return Response({
            "period": {"from": d_from, "to": d_to}, "rows": rows,
            "total_out": sum((r["amount"] for r in rows if r["amount"] < 0 and not r["cashless"]), ZERO),
            "total_in": sum((r["amount"] for r in rows if r["amount"] > 0), ZERO),
        })


class ParticipantViewSet(viewsets.ModelViewSet):
    """Участники закупок: список с расчётом, карточка, правило.

    GET /finance/participants/ — с итогами; GET /<id>/ — ещё и по накладным."""

    serializer_class = ParticipantSerializer
    permission_classes = [IsAdminOrAccountantRead]
    pagination_class = None
    queryset = Participant.objects.all()

    @staticmethod
    def _totals(t):
        return {k: v for k, v in t.items() if k != "participant"}

    def list(self, request, *args, **kwargs):
        from .reports.investors import investor_totals

        Participant.owner()
        totals = {t["participant"].pk: self._totals(t) for t in investor_totals()}
        return Response([
            {**self.get_serializer(p).data, "totals": totals.get(p.pk)} for p in self.get_queryset()
        ])

    def retrieve(self, request, *args, **kwargs):
        from .reports.investors import investor_totals, settlements

        person = self.get_object()
        totals = next(self._totals(t) for t in investor_totals() if t["participant"].pk == person.pk)
        supplies = []
        for s in settlements():
            mine = next((r for r in s["participants"] if r["participant"].pk == person.pk), None)
            if mine is None:
                continue
            supply = s["supply"]
            supplies.append({
                "supply": supply.pk, "number": supply.number, "received_on": supply.received_on,
                "supplier": supply.supplier.name if supply.supplier_id else "", "sold_out": s["sold_out"],
                "total_cost": s["total_cost"], "revenue": s["revenue"], "cost": s["cost"],
                "written_off": s["written_off"], **self._totals(mine),
            })
        payments = [
            {"id": e.pk, "date": e.happened_on, "article": e.article, "label": e.get_article_display(),
             "account": e.account, "amount": e.signed_amount, "note": e.note}
            for e in person.cash_entries.order_by("-happened_on", "-id")
        ]
        return Response({**self.get_serializer(person).data, "totals": totals,
                         "supplies": supplies, "payments": payments})

    LABELS = {
        "name": "имя", "phone": "телефон", "note": "примечание", "return_order": "порядок возврата",
        "profit_percent": "доля в прибыли, %", "guarantee_percent": "гарантия, %/мес",
        "commission_percent": "комиссия, %", "payout": "когда платить", "is_archived": "скрыт",
    }

    def perform_create(self, serializer):
        person = serializer.save()
        auditing.record(self.request.user, f"Участник закупок добавлен: {person.name}", "expense")

    def perform_update(self, serializer):
        before = auditing.snapshot(serializer.instance, self.LABELS)
        person = serializer.save()
        diff = auditing.changes(before, auditing.snapshot(person, self.LABELS), self.LABELS)
        if diff:
            auditing.record(self.request.user, f"Участник «{person.name}» изменён: {diff}", "expense")

    def destroy(self, request, *args, **kwargs):
        person = self.get_object()
        if person.is_owner or person.stakes.exists() or person.cash_entries.exists():
            return Response(
                {"detail": "У участника есть приходы или расчёты — его можно только скрыть."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        auditing.record(request.user, f"Участник закупок удалён: {person.name}", "expense")
        return super().destroy(request, *args, **kwargs)
