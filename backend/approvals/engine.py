"""Проверить запрос «вхолостую», отложить его и выполнить после согласия."""
from __future__ import annotations

import json
import re
from contextvars import ContextVar
from types import SimpleNamespace

from django.db import transaction
from django.test.client import RequestFactory
from django.urls import resolve
from django.utils import timezone

from accounts.models import User
from audit.models import AuditLog

from .models import ApprovalRequest

SAFE = ("GET", "HEAD", "OPTIONS")
# Инвестор согласует только закупку на склад и расчёты с поставщиком за неё
# (D-260). Расходы, касса, пересчёт, списания и налог проходят сразу — он их
# видит в истории операций, но не держит.
PURCHASES = re.compile(
    r"^/api/warehouse/(supplies|purchase-invoices|supplier-payments|supplier-opening-debts)/"
    r"|^/api/warehouse/rolls/\d+/pay-supplier/$"
)
# Предпросмотр ничего не меняет.
FREE = re.compile(r"/preview/$")
INVESTOR_FREE = re.compile(r"^/api/(approvals/|token/|finance/unlock/)")
LIMIT = 2 * 1024 * 1024

# Идёт проверка «вхолостую»: письма и сообщения наружу не отправляем.
rehearsing: ContextVar[bool] = ContextVar("approval_rehearsing", default=False)


def investors():
    return User.objects.filter(role=User.Role.INVESTOR, is_active=True)


def area_of(path: str, method: str) -> str | None:
    """Раздел, изменения которого согласуют, или None."""
    if method in SAFE or FREE.search(path):
        return None
    if PURCHASES.search(path):
        return "WAREHOUSE"
    # Роль и доступ самого инвестора: иначе согласование обходилось бы в два щелчка.
    found = re.match(r"^/api/staff/users/(\d+)/$", path)
    if found and investors().filter(pk=found.group(1)).exists():
        return "STAFF"
    return None


def _json(response):
    if hasattr(response, "render") and not getattr(response, "is_rendered", True):
        response.render()
    return getattr(response, "data", None)


def _supply_details(data) -> dict:
    """Если изменение касается прихода — как он будет выглядеть."""
    from rest_framework.utils.encoders import JSONEncoder

    from warehouse.models import Supply
    from warehouse.serializers import SupplySerializer

    if not isinstance(data, dict):
        return {}
    pk = data.get("supply") if set(data) == {"supply"} else data.get("id") if "landed_total" in data else None
    supply = Supply.objects.filter(pk=pk).first() if pk else None
    if supply is None:
        return {}
    keep = ("number", "supplier_name", "received_on", "is_opening", "currency", "total_cost", "paid_total", "debt",
            "debt_foreign", "cargo_total", "landed_total", "lines", "stakes", "cargos")
    # Цены сериализатор отдаёт по праву смотрящего; здесь смотрит инвестор, даже
    # если товар принял складовщик (ему самому цены прячет `views`).
    viewer = SimpleNamespace(is_admin_role=True, sees_money=True, is_authenticated=True)
    full = SupplySerializer(supply, context={"request": SimpleNamespace(user=viewer)}).data
    return json.loads(json.dumps({"supply": {k: full[k] for k in keep}}, cls=JSONEncoder))


def _rough(request) -> str:
    """Запись журнала не сделана — называем хотя бы действие и поля."""
    view = getattr(resolve(request.path_info).func, "cls", None)
    what = {"POST": "Добавить", "PUT": "Изменить", "PATCH": "Изменить", "DELETE": "Удалить"}.get(request.method, request.method)
    name = ""
    model = getattr(getattr(getattr(view, "serializer_class", None), "Meta", None), "model", None)
    if model is not None:
        name = str(model._meta.verbose_name)
    try:
        body = json.loads(request.body or b"{}")
        fields = ", ".join(f"{k}: {v}" for k, v in body.items() if not isinstance(v, (dict, list)) and v not in (None, ""))
    except (ValueError, AttributeError):
        fields = ""
    return f"{what}: {name or request.path_info}" + (f" ({fields})" if fields else "")


def rehearse(request, view, args, kwargs):
    """Выполнить и откатить. → (ответ, что записал бы журнал, подробности)."""
    token = rehearsing.set(True)
    last = AuditLog.objects.order_by("-pk").values_list("pk", flat=True).first() or 0
    try:
        with transaction.atomic():
            response = view(request, *args, **kwargs)
            data = _json(response)
            lines = list(AuditLog.objects.filter(pk__gt=last).order_by("pk").values_list("action", flat=True))
            details = _supply_details(data) if response.status_code < 400 else {}
            transaction.set_rollback(True)
    finally:
        rehearsing.reset(token)
    # Главное действие журнал пишет последним, подробности — раньше.
    return response, "\n".join(reversed(lines)) or _rough(request), details


def postpone(request, user, area, summary, details) -> ApprovalRequest:
    body = bytes(request.body)
    same = ApprovalRequest.objects.filter(
        status=ApprovalRequest.Status.PENDING, author=user, method=request.method, path=request.get_full_path(), body=body,
    ).first()
    if same:
        return same
    return ApprovalRequest.objects.create(
        author=user, method=request.method, path=request.get_full_path(), body=body, area=area,
        content_type=request.META.get("CONTENT_TYPE", "")[:255], host=request.get_host()[:255],
        summary=summary, details=details,
    )


def execute(item: ApprovalRequest) -> tuple[bool, str]:
    """Выполнить согласованное. → (получилось, причина отказа)."""
    if not item.author.is_active:
        return False, "Учётная запись автора отключена."
    request = RequestFactory().generic(
        item.method, item.path, data=bytes(item.body), content_type=item.content_type or "application/json",
        HTTP_HOST=item.host or "localhost",
    )
    request._force_auth_user = item.author
    request.user = item.author
    request.approved_replay = True          # с момента запроса склад мог измениться
    match = resolve(request.path_info)
    with transaction.atomic():
        response = match.func(request, *match.args, **match.kwargs)
        data = _json(response)
        if response.status_code < 400:
            return True, ""
        transaction.set_rollback(True)
    return False, _reason(data)


def _reason(data) -> str:
    if isinstance(data, dict):
        return str(data.get("detail") or "; ".join(_reason(v) for v in data.values()))[:500]
    if isinstance(data, (list, tuple)):
        return "; ".join(_reason(v) for v in data)[:500]
    return str(data or "Не удалось выполнить.")[:500]


def finish(item: ApprovalRequest, status, note="") -> ApprovalRequest:
    item.status, item.note, item.decided_at = status, note[:500], timezone.now()
    item.save(update_fields=["status", "note", "decided_at"])
    return item
