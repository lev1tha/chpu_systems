"""Аванс клиента — своей статьёй кассы (D-243), полученные дивиденды (D-246).

Авансы, принятые раньше, лежали в книге как «Оплата от клиента» без чека.
Находим их по самим авансам: тот же день, сумма и подпись «Аванс клиента «…».
"""
from django.db import migrations, models

NOTE = "Аванс клиента «"


def to_advance(apps, schema_editor):
    CashEntry = apps.get_model("finance", "CashEntry")
    ClientAdvance = apps.get_model("clients", "ClientAdvance")
    for advance in ClientAdvance.objects.filter(is_opening=False).order_by("id"):
        entry = CashEntry.objects.filter(
            article="SALE", kind="IN", receipt__isnull=True, is_auto=True, note__startswith=NOTE,
            happened_on=advance.paid_on, amount=advance.amount,
        ).order_by("id").first()
        if entry:
            entry.article = "ADVANCE"
            entry.save(update_fields=["article"])


def back(apps, schema_editor):
    CashEntry = apps.get_model("finance", "CashEntry")
    CashEntry.objects.filter(article="ADVANCE").update(article="SALE")
    # Прежний код такой статьи не знает: деньги остаются в книге как «Прочее».
    CashEntry.objects.filter(article="DIVIDEND_IN").update(article="OTHER")


class Migration(migrations.Migration):

    dependencies = [
        ("finance", "0023_investor_role"),
        ("clients", "0008_opening_payment_cancel"),
    ]

    operations = [
        migrations.AlterField(
            model_name="cashentry",
            name="article",
            field=models.CharField(
                choices=[
                    ("SALE", "Оплата от клиента"),
                    ("ADVANCE", "Аванс от клиента"),
                    ("CHANGE", "Сдача клиенту"),
                    ("REFUND", "Возврат клиенту"),
                    ("UNPAY", "Откат оплаты"),
                    ("SUPPLY", "Оплата поставщику"),
                    ("EXPENSE", "Расход цеха"),
                    ("SALARY", "Зарплата"),
                    ("TRANSFER", "Инкассация / перевод"),
                    ("DEPOSIT", "Вложение владельца"),
                    ("OWNER_OUT", "Изъятие владельцем"),
                    ("LOAN_IN", "Займ или кредит получен"),
                    ("LOAN_OUT", "Займ или кредит погашен"),
                    ("COUNT", "Пересчёт кассы"),
                    ("OPENING", "Ввод начального остатка"),
                    ("PAYROLL", "Выплата зарплаты по ведомости"),
                    ("DIVIDEND", "Дивиденды выплачены"),
                    ("DIVIDEND_IN", "Дивиденды получены"),
                    ("INVESTOR_IN", "Взнос участника"),
                    ("INVESTOR_OUT", "Выплата участнику"),
                    ("OTHER", "Прочее"),
                ],
                default="OTHER", max_length=20, verbose_name="статья"),
        ),
        migrations.RunPython(to_advance, back),
    ]
