"""Согласование изменений инвестором (D-240)."""
from django.db import models
from django.utils.translation import gettext_lazy as _


class ApprovalRequest(models.Model):
    """Изменение склада или финансов, которое ждёт согласия инвестора.

    Хранится сам запрос: согласились — он выполняется тем же кодом и от имени
    того же человека. До согласия в базе не меняется ничего."""

    class Status(models.TextChoices):
        PENDING = "PENDING", _("Ждёт согласия")
        APPROVED = "APPROVED", _("Согласовано")
        REJECTED = "REJECTED", _("Отклонено")
        CANCELLED = "CANCELLED", _("Отозвано")
        # Согласились, а выполнить уже нельзя: материал продали, период закрыли.
        FAILED = "FAILED", _("Не выполнено")

    author = models.ForeignKey("accounts.User", on_delete=models.PROTECT, related_name="approval_requests")
    method = models.CharField(max_length=10)
    path = models.TextField()
    content_type = models.CharField(max_length=255, blank=True)
    body = models.BinaryField(default=bytes)
    host = models.CharField(max_length=255, blank=True)
    area = models.CharField(_("раздел"), max_length=20)
    summary = models.TextField(_("что изменится"))
    # Приход — строками и «чьи деньги», чтобы инвестор сверил, кто сколько дал.
    details = models.JSONField(default=dict, blank=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.PENDING, db_index=True)
    note = models.CharField(_("причина"), max_length=500, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    decided_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        verbose_name = _("согласование")
        verbose_name_plural = _("согласования")
        ordering = ["-created_at", "-id"]

    def __str__(self) -> str:
        return f"{self.get_status_display()}: {self.summary[:80]}"


class ApprovalVote(models.Model):
    """Согласие одного инвестора. Нужны согласия всех действующих."""

    request = models.ForeignKey(ApprovalRequest, on_delete=models.CASCADE, related_name="votes")
    user = models.ForeignKey("accounts.User", on_delete=models.PROTECT, related_name="approval_votes")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["request", "user"], name="approval_one_vote")]
