"""Чистый старт финансовой части: обнуление истории и перенос остатков склада."""
from datetime import date

from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

from finance.reset import reset_to_opening


class Command(BaseCommand):
    help = (
        "Обнулить операционную и финансовую историю на заданную дату и перенести "
        "текущие остатки склада в накладную начальных остатков (is_opening=True). "
        "Без --confirm работает в режиме dry-run."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--as-of",
            help="Дата чистого старта (YYYY-MM-DD). По умолчанию — сегодня.",
        )
        parser.add_argument(
            "--confirm",
            action="store_true",
            help="Выполнить сброс по-настоящему (без флага только предпросмотр).",
        )
        parser.add_argument(
            "--keep-leftovers",
            action="store_true",
            help="Не удалять записи на полке обрезков (отвязываются от чеков).",
        )
        parser.add_argument(
            "--keep-audit",
            action="store_true",
            help="Не удалять старый журнал аудита.",
        )

    def handle(self, *args, **options):
        raw_date = options.get("as_of")
        if raw_date:
            try:
                as_of = date.fromisoformat(raw_date)
            except ValueError as exc:
                raise CommandError(f"Некорректная дата --as-of '{raw_date}'. Ожидается YYYY-MM-DD.") from exc
        else:
            as_of = timezone.localdate()

        dry_run = not options["confirm"]
        try:
            result = reset_to_opening(
                as_of=as_of,
                dry_run=dry_run,
                keep_leftovers=options["keep_leftovers"],
                keep_audit=options["keep_audit"],
            )
        except (ValueError, RuntimeError) as exc:
            raise CommandError(str(exc)) from exc

        mode = "ПРОБНЫЙ ЗАПУСК (dry-run)" if dry_run else "ВЫПОЛНЕНО"
        self.stdout.write(self.style.WARNING(f"Режим: {mode}"))
        self.stdout.write(f"Дата чистого старта: {result['as_of']:%d.%m.%Y}")

        self.stdout.write("\nСохраняются справочники:")
        for key, value in result["preserved_counts"].items():
            self.stdout.write(f"  {key}: {value}")

        total_deleted = sum(result["deleted_counts"].values())
        self.stdout.write(f"\nБудет удалено / удалено записей (всего {total_deleted}):")
        for key, value in result["deleted_counts"].items():
            if value:
                self.stdout.write(f"  {key}: {value}")

        self.stdout.write("\nПеренос остатков склада:")
        self.stdout.write(f"  материалов с остатком > 0: {result['opening_materials']}")
        self.stdout.write(f"  переносимых партий: {result['opening_lots']}")
        self.stdout.write(f"  общая стоимость склада: {result['opening_value']} сом")
        if result["opening_supply_number"]:
            self.stdout.write(f"  накладная начальных остатков: {result['opening_supply_number']}")

        negatives = result["negative_materials"]
        if negatives:
            self.stdout.write(
                self.style.WARNING(f"  отрицательных остатков (обнуляются): {len(negatives)}")
            )
            for mat in negatives:
                self.stdout.write(f"    - {mat['name']} (#{mat['id']}): {mat['quantity']} {mat['unit']}")

        if dry_run:
            self.stdout.write(
                self.style.WARNING(
                    "\nИзменения НЕ выполнены. Для реального сброса добавьте --confirm."
                )
            )
            return

        self.stdout.write(
            f"\nПовторяющиеся траты: сдвинуто={result['recurring_shifted']}, "
            f"деактивировано={result['recurring_deactivated']}"
        )
        checks = result["checks"]
        self.stdout.write(self.style.SUCCESS("\nПроверка отчётов (внутри транзакции): OK"))
        self.stdout.write(
            f"  ОПиУ: выручка={checks['pnl_revenue']}, себестоимость={checks['pnl_cogs_total']}, "
            f"чистая прибыль={checks['pnl_net_profit']}"
        )
        self.stdout.write(
            f"  ОДДС: начало={checks['cashflow_opening']}, поток={checks['cashflow_net_flow']}, "
            f"вне потока={checks['cashflow_outside']}, конец={checks['cashflow_closing']}"
        )
        self.stdout.write(
            f"  Сверка: не объяснено={checks['bridge_unexplained']}, "
            f"поток={checks['bridge_net_cash_flow']}"
        )
        self.stdout.write(
            f"  Баланс: активы={checks['balance_assets_total']}, "
            f"обязательства={checks['balance_liabilities_total']}, "
            f"капитал={checks['balance_equity_total']}, "
            f"расхождение={checks['balance_gap']}"
        )
