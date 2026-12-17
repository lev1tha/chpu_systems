"""Изменения склада и финансов — только с согласия инвестора (D-240)."""
from django.http import JsonResponse
from rest_framework.exceptions import APIException
from rest_framework.request import Request

from accounts.authentication import CloudeJWTAuthentication
from accounts.models import User

from . import engine


def _user(request):
    """Кто стучится: JWT разбирает DRF, а он — внутри вьюхи, то есть позже."""
    forced = getattr(request, "_force_auth_user", None)
    if forced is not None:
        return forced
    try:
        found = CloudeJWTAuthentication().authenticate(Request(request))
    except APIException:
        return None            # отказ с верным текстом даст сама вьюха
    return found[0] if found else None


class ApprovalMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        return self.get_response(request)

    def process_view(self, request, view, args, kwargs):
        path = request.path_info
        if request.method in engine.SAFE or not path.startswith("/api/"):
            return None
        user = _user(request)
        if not isinstance(user, User):
            return None
        if user.role == User.Role.INVESTOR:
            if engine.INVESTOR_FREE.search(path):
                return None
            return JsonResponse({"detail": "Инвестор смотрит и согласует, но сам ничего не меняет."}, status=403)
        # Пароль инвестора знает только он: иначе согласие дал бы кто угодно.
        if path.startswith("/api/staff/users/") and path.endswith("/set-password/"):
            pk = path.split("/")[4]
            if pk.isdigit() and engine.investors().filter(pk=pk).exists():
                return JsonResponse({"detail": "Пароль инвестора здесь не меняют: вход — его подпись. Забыл пароль — "
                                               "сбрасывают на сервере."}, status=403)
        area = engine.area_of(path, request.method)
        if area is None or not engine.investors().exists():
            return None
        if len(request.body) > engine.LIMIT:
            return JsonResponse({"detail": "Слишком большой запрос для согласования."}, status=413)
        # Не пройдёт и так (права, ошибка в цифрах, вопрос «точно?») — сразу ответ.
        response, summary, details = engine.rehearse(request, view, args, kwargs)
        if response.status_code >= 400:
            return response
        item = engine.postpone(request, user, area, summary, details)
        return JsonResponse({
            "approval": item.pk, "summary": item.summary,
            "detail": "Отправлено инвестору. Изменение вступит в силу после его согласия.",
        }, status=202)
