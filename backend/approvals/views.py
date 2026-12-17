from __future__ import annotations

import re

from django.db import transaction
from rest_framework import mixins, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from accounts.models import User
from audit.models import AuditLog

from . import engine
from .models import ApprovalRequest, ApprovalVote

S = ApprovalRequest.Status


class ApprovalSerializer(serializers.ModelSerializer):
    author_name = serializers.CharField(source="author.username", read_only=True)
    status_label = serializers.CharField(source="get_status_display", read_only=True)
    approved_by = serializers.SerializerMethodField()
    mine = serializers.SerializerMethodField()
    voted = serializers.SerializerMethodField()

    class Meta:
        model = ApprovalRequest
        fields = ["id", "area", "summary", "details", "status", "status_label", "note", "author_name", "mine",
                  "voted", "approved_by", "created_at", "decided_at"]

    def get_approved_by(self, obj):
        return [v.user.username for v in obj.votes.all()]

    def get_voted(self, obj):
        return any(v.user_id == self.context["request"].user.pk for v in obj.votes.all())

    def get_mine(self, obj):
        return obj.author_id == self.context["request"].user.pk

    def to_representation(self, obj):
        data = super().to_representation(obj)
        if not self.context["request"].user.sees_money:
            # Складовщику закупочные суммы закрыты (STAFF-07) и здесь.
            data["details"] = {}
            data["summary"] = re.sub(r"\d[\d\s.,]*сом", "… сом", data["summary"])
        return data


class ApprovalViewSet(mixins.ListModelMixin, mixins.RetrieveModelMixin, viewsets.GenericViewSet):
    """GET /api/approvals/?status=PENDING|done — очередь. POST <id>/approve/,
    <id>/reject/ {note} — инвестор; <id>/cancel/ — отозвать своё."""

    serializer_class = ApprovalSerializer
    permission_classes = [IsAuthenticated]

    def get_queryset(self):
        qs = ApprovalRequest.objects.select_related("author").prefetch_related("votes__user")
        user = self.request.user
        # Складовщик видит только своё: в чужих — закупочные цены.
        if not (user.sees_money or user.role == User.Role.INVESTOR):
            qs = qs.filter(author=user)
        wanted = self.request.query_params.get("status")
        if self.action == "list" and wanted:
            qs = qs.exclude(status=S.PENDING) if wanted == "done" else qs.filter(status=wanted)
        return qs

    @action(detail=False, methods=["get"])
    def summary(self, request):
        """Сколько ждёт и включено ли согласование — для меню."""
        waiting = self.get_queryset().filter(status=S.PENDING)
        if request.user.role == User.Role.INVESTOR:
            waiting = waiting.exclude(votes__user=request.user)
        return Response({"enabled": engine.investors().exists(), "waiting": waiting.count()})

    def _locked(self):
        item = self.get_object()
        item = ApprovalRequest.objects.select_for_update().get(pk=item.pk)
        return item if item.status == S.PENDING else None

    def _done(self, item):
        item = self.get_queryset().get(pk=item.pk)
        return Response(self.get_serializer(item).data)

    CLOSED = {"detail": "По этому изменению решение уже принято."}

    @action(detail=True, methods=["post"])
    def approve(self, request, pk=None):
        if request.user.role != User.Role.INVESTOR:
            return Response({"detail": "Согласует только инвестор."}, status=status.HTTP_403_FORBIDDEN)
        with transaction.atomic():
            item = self._locked()
            if item is None:
                return Response(self.CLOSED, status=status.HTTP_400_BAD_REQUEST)
            ApprovalVote.objects.get_or_create(request=item, user=request.user)
            given = set(item.votes.values_list("user_id", flat=True))
            if set(engine.investors().values_list("pk", flat=True)) - given:
                return self._done(item)
            ok, why = engine.execute(item)
            engine.finish(item, S.APPROVED if ok else S.FAILED, why)
            AuditLog.record(
                request.user,
                f"Согласовано: {item.summary}" if ok else f"Согласовано, но не выполнено ({why}): {item.summary}",
            )
        return self._done(item)

    @action(detail=True, methods=["post"])
    def reject(self, request, pk=None):
        if request.user.role != User.Role.INVESTOR:
            return Response({"detail": "Отклоняет только инвестор."}, status=status.HTTP_403_FORBIDDEN)
        with transaction.atomic():
            item = self._locked()
            if item is None:
                return Response(self.CLOSED, status=status.HTTP_400_BAD_REQUEST)
            note = str(request.data.get("note") or "")
            engine.finish(item, S.REJECTED, note)
            AuditLog.record(request.user, f"Отклонено{f' ({note})' if note else ''}: {item.summary}")
        return self._done(item)

    @action(detail=True, methods=["post"])
    def cancel(self, request, pk=None):
        with transaction.atomic():
            item = self._locked()
            if item is None:
                return Response(self.CLOSED, status=status.HTTP_400_BAD_REQUEST)
            if item.author_id != request.user.pk:
                return Response({"detail": "Отозвать может только автор."}, status=status.HTTP_403_FORBIDDEN)
            engine.finish(item, S.CANCELLED)
            AuditLog.record(request.user, f"Отозвано с согласования: {item.summary}")
        return self._done(item)
