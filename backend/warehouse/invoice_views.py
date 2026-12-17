"""Счета на оплату поставщикам (D-220)."""
from __future__ import annotations

from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from accounts.permissions import IsAdmin, IsNotAccountant
from audit.models import AuditLog
from finance.periods import ensure_open

from .invoices import pay_invoice, receive_invoice, save_invoice
from .models import Material, PurchaseInvoice, Supply
from .supplies import SupplyError
from .views import _parse_day

BAD = status.HTTP_400_BAD_REQUEST


class PurchaseInvoiceSerializer(serializers.ModelSerializer):
    supplier_name = serializers.CharField(source="supplier.name", read_only=True)
    supplier_inn = serializers.CharField(source="supplier.inn", read_only=True)
    supplier_phone = serializers.CharField(source="supplier.phone", read_only=True)
    label = serializers.CharField(read_only=True)
    received_on = serializers.DateField(source="supply.received_on", read_only=True, default=None)
    paid = serializers.DecimalField(max_digits=14, decimal_places=2, read_only=True)
    left = serializers.DecimalField(max_digits=14, decimal_places=2, read_only=True)
    lines = serializers.SerializerMethodField()

    class Meta:
        model = PurchaseInvoice
        fields = [
            "id", "number", "label", "supplier", "supplier_name", "supplier_inn", "supplier_phone", "issued_on",
            "currency", "rate", "total", "total_fc", "paid", "left", "note", "lines", "form", "supply", "received_on", "created_at",
        ]
        read_only_fields = fields

    def get_lines(self, obj):
        """Позиции для списка и печати — без долей, инвесторов и карго."""
        if "names" not in self.context:
            self.context["names"] = {m.pk: m for m in Material.objects.only("name", "unit")}
        out = []
        for ln in obj.body.get("lines") or []:
            m = self.context["names"].get(ln.get("material"))
            unit = {"SHEET": "SHEET", "ROLL": "M"}.get(ln.get("form"), m.unit if m else "")
            out.append({
                "name": m.name if m else "—", "form": ln.get("form"), "unit": unit,
                "quantity": ln.get({"SHEET": "sheet_count", "ROLL": "length"}.get(ln.get("form"), "quantity")),
                "width": ln.get("width"), "height": ln.get("height"),
                "sum": ln.get("cost_fc") if obj.currency != "KGS" else ln.get("cost"),
            })
        return out

    def to_representation(self, obj):
        data = super().to_representation(obj)
        if not getattr(self.context["request"].user, "sees_money", False):
            # Складовщику — что и от кого ждать, без денег (STAFF-07).
            for key in ("rate", "total", "total_fc", "paid", "left", "form", "note"):
                data[key] = None
            data["lines"] = [{**ln, "sum": None} for ln in data["lines"]]
        return data


class PurchaseInvoiceViewSet(viewsets.ModelViewSet):
    """GET — счета, по которым ждём товар (`?received=1` — уже принятые).
    POST/PUT {body, form} — выписать, править. POST <id>/pay/ — оплатить,
    <id>/receive/ — принять на склад как в счёте (может и складовщик)."""

    serializer_class = PurchaseInvoiceSerializer
    permission_classes = [IsAuthenticated, IsNotAccountant]
    pagination_class = None
    http_method_names = ["get", "post", "put", "delete", "head", "options"]

    def get_permissions(self):
        if self.action in ("create", "update", "destroy", "pay"):
            return [IsAdmin()]
        return super().get_permissions()

    def get_queryset(self):
        qs = PurchaseInvoice.objects.select_related("supplier", "supply").prefetch_related("payments")
        if self.action == "list":
            # Заявки — история: `?received=1` — уже на складе, `?all=1` — все (D-237).
            if self.request.query_params.get("all") != "1":
                qs = qs.filter(supply__isnull=self.request.query_params.get("received") != "1")
            search = (self.request.query_params.get("search") or "").strip()
            if search:
                qs = qs.filter(Q(number__icontains=search) | Q(supplier__name__icontains=search))
        return qs

    def _save(self, request, invoice=None):
        day = _parse_day(request.data.get("issued_on"))
        if day is False:
            return Response({"detail": "Некорректная дата заявки."}, status=BAD)
        pay = request.data.get("pay") or None
        try:
            with transaction.atomic():
                saved = save_invoice({**request.data, "issued_on": day}, user=request.user, invoice=invoice)
                if pay and invoice is None:
                    pay_invoice(saved, amount=pay.get("amount"), account=pay.get("account"), paid_on=day, user=request.user)
        except SupplyError as exc:
            return Response({"detail": str(exc)}, status=BAD)
        AuditLog.record(
            request.user,
            f"Заявка поставщику {saved.label} от {saved.supplier.name}: {saved.total} сом"
            + (" — исправлена" if invoice else "") + (", оплачена сразу" if pay and not invoice else ""),
        )
        return self._fresh(saved, status.HTTP_200_OK if invoice else status.HTTP_201_CREATED)

    def _fresh(self, invoice, code=status.HTTP_200_OK):
        return Response(self.get_serializer(self.get_queryset().get(pk=invoice.pk)).data, status=code)

    def create(self, request, *args, **kwargs):
        return self._save(request)

    def update(self, request, *args, **kwargs):
        return self._save(request, self.get_object())

    def destroy(self, request, *args, **kwargs):
        invoice = self.get_object()
        if invoice.supply_id:
            return Response({"detail": "Товар по заявке уже на складе — отмените приход."}, status=BAD)
        text = f"Заявка поставщику {invoice.label} от {invoice.supplier.name} на {invoice.total} сом удалена"
        if invoice.paid:
            text += f"; оплаченные {invoice.paid} сом остались авансом у поставщика"
        invoice.delete()
        AuditLog.record(request.user, text)
        return Response(status=status.HTTP_204_NO_CONTENT)

    @action(detail=True, methods=["post"])
    def pay(self, request, pk=None):
        invoice = self.get_object()
        day = _parse_day(request.data.get("paid_on"))
        if day is False:
            return Response({"detail": "Некорректная дата оплаты."}, status=BAD)
        try:
            payment = pay_invoice(
                invoice, amount=request.data.get("amount"), account=request.data.get("account"), paid_on=day,
                note=str(request.data.get("note") or ""), user=request.user,
            )
        except SupplyError as exc:
            return Response({"detail": str(exc)}, status=BAD)
        AuditLog.record(
            request.user,
            f"Оплачена заявка {invoice.label}, {invoice.supplier.name}: {payment.amount} сом, "
            f"{payment.get_account_display()}, {payment.paid_on:%d.%m.%Y}",
        )
        return self._fresh(invoice)

    @action(detail=True, methods=["post"])
    def receive(self, request, pk=None):
        invoice = self.get_object()
        day = _parse_day(request.data.get("received_on"))
        if day is False:
            return Response({"detail": "Некорректная дата прихода."}, status=BAD)
        ensure_open(day or timezone.localdate(), "Принять товар этой датой")
        try:
            supply = receive_invoice(
                invoice, day=day, user=request.user,
                own_money=request.user.is_admin_role and bool(request.data.get("own_money")),
                counts=request.data.get("counts"))
        except SupplyError as exc:
            return Response({"detail": str(exc)}, status=BAD)
        supply = Supply.objects.get(pk=supply.pk)
        AuditLog.record(
            request.user,
            f"Товар по заявке {invoice.label} от {invoice.supplier.name} принят на склад: "
            f"{supply.lines.count()} поз. на {supply.total_cost} сом",
        )
        return Response({"supply": supply.pk}, status=status.HTTP_201_CREATED)
