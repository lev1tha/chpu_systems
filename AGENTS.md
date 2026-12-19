# AGENTS.md — «ЧПУ Система» (`typography_wherehouse`)

Компактная техническая инструкция для агентов и разработчиков. Детали бизнес-правил и хронология — в `docs/HANDOVER.md`, `docs/CONTINUE_HERE.md`, `docs/DECISIONS.md` (решения `D-…`), деплой — в `docs/DEPLOY.md` и `docs/STAGING.md`.

> **Боевые данные:** на проде (`chpucenter.com`) живая база. Никакого `down -v`, пересборки `0001_initial`, переименования выложенных миграций и запуска `seed` на проде. Коммиты пишем на русском без `Co-Authored-By`.

---

## 1. Назначение, стек и архитектура модулей

**Раскладка папок (с декабря 2026):**

| Папка | Что внутри |
|---|---|
| `backend/` | Django: приложения, `config/`, `manage.py`, `requirements*.txt`, `.env.example`; локальные `.env`, `db.sqlite3`, `media/` (не в git) |
| `frontend/` | React (Vite) |
| `docs/` | Инструкции, решения, аудиты, `ui-review/`; `user-guide/` — локально, не в git |
| `deploy/` | Бэкап, стенд, nginx, точка входа контейнера |
| корень | `Dockerfile`, `docker-compose.*.yml`, `.env.prod.example`, `.env.staging.example`, `.venv/` |

Пути к модулям Django ниже указаны **относительно `backend/`** (`sales/sale_service.py` = `backend/sales/sale_service.py`).

**Назначение:** учётная и POS-система для мастерской ЧПУ- и лазерной резки / рекламно-производственного цеха (бренд в UI — **«ЧПУ Система»**; внутреннее имя `Cloude` и модель `PrintingService` остались исторически). Объединяет склад материалов, расчёт и оформление заказов (резка, гравировка, монтаж, продажа листов/рулонов/обрезков), CRM с клиентским порталом, кассовую книгу, управленческую отчётность (ОПиУ, ОДДС, Сверка) и ведомость зарплат, учёт долевых участников закупки (инвесторов).

**Стек:**
- **Backend:** Python 3.13 + Django 6.0.9 + DRF 3.17.2 + SimpleJWT (`token_blacklist`, ротация refresh) + `django-filter` + `django-modeltranslation` (RU/KY/EN) + `gunicorn` + `psycopg[binary]` v3.
- **Frontend:** React 18 + Vite 5 + React Router 6 + Axios + `i18next` (`frontend/`, RU/KY/EN).
- **БД и кэш:** SQLite локально (`backend/db.sqlite3`), PostgreSQL 17 в CI/staging/prod; кэш в БД (`DatabaseCache`, таблица `django_cache` — для общего throttling между воркерами gunicorn).
- **Роутинг:** `/api/*` и `/django-admin/*` → Django; всё остальное → SPA React. **Не переносить Django-админку на `/admin/`** — этот префикс занят экранами админки в React (`backend/config/urls.py`, `deploy/nginx/*`, `docker-compose.*.yml` менять только синхронно).

### Модули (Django apps)

| App | Ответственность и ключевые модели/сервисы |
|---|---|
| `accounts` | `User` (роли `ADMIN`, `STOREKEEPER` — «Складовщик»/«Кладовщик», `ACCOUNTANT` — строго read-only, `INVESTOR` — чтение как у бухгалтера + согласие на закупки; `is_accountant_role` истинно и для инвестора), `Profile`, `Employee`; JWT (`CloudeJWTAuthentication`, отзыв по `credentials_version`), throttling входа, права (`permissions.py`). |
| `approvals` | Согласие инвестора: `ApprovalRequest`, `ApprovalVote`, `middleware.py` (перехват запросов), `engine.py` (какие адреса согласуются, проверка «вхолостую», исполнение). |
| `warehouse` | `Material` (`MaterialType`, `ProductionSite`, `intake_form`: `PIECE`/`SHEET`/`ROLL`, `unit`: `SQM`/`METER`/`PIECE`/`KG`/`LITER`, `kim_percent`, `MaterialPriceTier`), партии `Roll` (FIFO), `InventoryLog` + `InventoryLogLot`, `LotPlacement`/`StockTransfer`, поставщики и накладные (`Supplier`, `Supply`, `SupplyLine`, `SupplierPayment`, `SupplierReturn`, `SupplierOpeningDebt`), заявки поставщику `PurchaseInvoice`, карго `CargoShare`/`CargoAdjustment`, доли участников в партии `SupplyStake`, полка обрезков `Leftover`, снимки `StockSnapshot`. Сервисы: `stock.py`, `rolls.py`, `supplies.py`, `lot_correction.py`, `fifo_recalc.py`, `leftovers.py`, `sites.py`, `waste.py`, `cargo.py`, `stakes.py`, `invoices.py`, `counting.py` (пересчёт остатков). |
| `services` | Типографские/производственные услуги: `PrintingService` (`CUTTING` на станке `CNC`/`LASER`, `ENGRAVING`, `INSTALL_INTERIOR`, `INSTALL_EXTERIOR`, `WASTE`, `OTHER`), техкарты расходников `ServiceRecipe` (`PER_SQM`, `PER_PM`, `FIXED`), прайс-правила `PricingSettings` (singleton `pk=1`), `ThicknessCoefficient`, `RateMatrixEntry`, расчёт ставок `pricing.py`. |
| `sales` | Заказы/чеки `Receipt` (`order_number`, производство `PROCESSING → READY → PARTIALLY_ISSUED → ISSUED`), строки `TransactionItem` + `TransactionItemLot`, оплаты `Payment`, КП `Quote`, платёжные поручения `PaymentOrder` (продажа «По счёту»), идемпотентность `IdempotencyRecord`. Вся бизнес-логика — в `sale_service.py` и `pricing_rules.py`. |
| `clients` | CRM `Client` (нормализация телефона `phones.py`, скидка, лимит долга), `ClientPrice` (договорные цены), `ClientAdvance`/`BalanceOffset`, входящие остатки `OpeningBalance`/`OpeningDebtPayment`, `ReferralBonus`, склейка `merge.py`, `ClientSettings` + изолированный портал `/api/customer/` (JWT `scope=customer`). |
| `finance` | `ExpenseKind`, `ExpenseEntry`, `RecurringExpense`, `CashEntry` (`cash.py`, счета `CASH`/`BANK`), `PeriodLock` (`periods.py`), `TaxRate`, `FinanceSettings`, долевые участники `Participant`, ввод начального остатка `opening_cash.py`, план статей `chart.py`, ведомость зарплат (`payroll.py`, `payroll_models.py`), единый слой отчётов `finance/reports/` (`summary`, `pnl`, `cashflow`, `balance`, `investors`, `bridge`, `overview`, `work`, `whatif`) и `material_sheet.py`. Доступ к финансовым экранам закрыт вторым паролем `FINANCE_PASSWORD` (30 мин). |
| `audit` | `AuditLog` (аудит действий персонала) + дашборд `/api/audit/dashboard/` и аналитика `/api/audit/client-purchases/`. |
| `integrations` | Telegram-алерты персоналу (низкий остаток) и клиентский бот (`run_customer_bot` / вебхук с `TELEGRAM_WEBHOOK_SECRET`); шлюзы оплаты `payments.py` (`mock` по умолчанию, `freedompay`). |

### Связь складского учёта и производственных заказов
1. **Разделение строки материала и работы:** заказ на резку (`CUTTING`) или внутреннюю установку создаёт в `Receipt` две строки `TransactionItem` — материал (`MATERIAL`, площадь/метры/листы) и работу (`SERVICE`, пог.м реза или кв.м со ссылкой на `work_material` и станок `CNC`/`LASER`).
2. **Момент списания (резерва нет, списание по способу оплаты):** при `CASH`/`MBANK`/`DEMIRBANK` склад списывается немедленно в `create_sale()` (`stock_deducted=True`). При `INVOICE` («По счёту», D-236/D-238) товар уходит и долг возникает сразу (`sold_at`), а выручка и себестоимость признаются днём полной оплаты (`revenue_recognized_at`, `recognize_sale`). При `ONLINE` чек создаётся в `PENDING` **без списания** — материал уходит только в `confirm_payment()` после вебхука оплаты.
3. **FIFO-списание и техкарты:** площадные и партийные материалы списываются FIFO (старые партии `Roll` первыми, с учётом `kim_percent`, `preferred_roll`, `offcut_area`), фиксируя `cost_total` на строке чека, разбивку в `TransactionItemLot` и записи `InventoryLog(SALE)` + `InventoryLogLot`. Для услуг параллельно списываются расходники по `ServiceRecipe` (`PER_SQM` от площади куска `width × length × parts_count`, `PER_PM` от длины реза, `FIXED` на строку).
4. **Полка остатков и отходы:** продажа кусков с полки (`Leftover`) блокирует и пересчитывает `pieces_left` (`leftovers.lock_for_sale`/`resync`); услуга `WASTE` склад повторно не списывает.
5. **Возврат:** `refund_receipt()` возвращает материал в исходные партии из `TransactionItemLot` (и разархивирует скрытый `Material`), а выручку/себестоимость уменьшает **датой возврата** (`returned_at`), не меняя закрытый месяц заказа.

### Закупки, инвестор и отчёты (Финансы v3, D-206…D-262)
- **Себестоимость партии включает карго;** пришедшее позже карго делится между непроданным остатком и себестоимостью текущего месяца, закрытые месяцы не меняются (D-206, D-207).
- **Заявка (`PurchaseInvoice`) не двигает склад и долг** до «Принять на склад»; оплата по ней — аванс поставщику (D-220, D-221).
- **Складовщик принимает и пересчитывает товар сам, но денег не видит:** строка без суммы помечается `price_known=False`, цену вписывает администратор (D-250, D-252).
- **Согласие инвестора (D-260, сузило D-240/D-242):** при действующем инвесторе приходы, заявки, оплаты и начальные долги поставщикам, а также правка учётки инвестора отвечают `202` с `approval` и исполняются после согласия. Расходы, касса, пересчёт, списания, налог и продажи проходят сразу. Новый адрес закупки добавлять в `PURCHASES` в `approvals/engine.py`; на фронте учитывать ответ `202`.
- **Формы отчётов — ОПиУ, ОДДС и Баланс — связаны.** Дивиденды и изъятия прибыль не уменьшают (D-213), аванс клиента — не выручка (D-243), расхождение Баланса показывается отдельной строкой (D-216).
- **Касса:** режима «Одна сторона» нет, длину реза вписывает мастер (D-261); если станков несколько, станок выбирают явно (D-262).

### Экраны по ролям (`frontend/src/App.jsx`)
`/admin/*` — администратор, `/app/*` — складовщик, `/acc/*` — бухгалтер, `/inv/*` — инвестор, `/me` — клиент. Ссылка на `/admin/...` из общего компонента вернёт другую роль на её главную. Тексты — сразу в `ru.json`, `ky.json`, `en.json`; цвета — CSS-переменные из `frontend/src/index.css`.

---

## 2. Окружение, запуск и тесты

### Локальная разработка (`.venv`, порты `8710` / `5710`)
Порты проекта нестандартные (рядом работают другие проекты). `BACKEND_PORT` одновременно меняет порт Django и прокси Vite.

Команды `manage.py` выполняются **из `backend/`** (или `.venv/bin/python backend/manage.py …` из корня), `docker compose` — из корня.

```bash
# Первый раз, из корня: python3 -m venv .venv
source .venv/bin/activate
cd backend
pip install -r requirements.txt
cp .env.example .env                     # первый раз
python manage.py migrate
python manage.py createcachetable        # ОБЯЗАТЕЛЬНО на чистой БД — иначе /api/token/ → 500
SEED_PASSWORD='<пароль>' python manage.py seed   # только на пустой локальной БД!
python manage.py runserver               # 127.0.0.1:8710 (переопределение: BACKEND_PORT=8720)

# Второй терминал, из корня — фронтенд:
npm --prefix frontend install            # первый раз
npm --prefix frontend run dev            # http://localhost:5710 (FRONTEND_PORT=5720)

# Клиентский Telegram-бот (из backend/, если задан токен):
python manage.py run_customer_bot
```
Конфигурации запуска (включая демо-сайт руководства на `8790`/`5790` с изолированной `docs/user-guide/tools/demo/demo.sqlite3`) описаны в `.claude/launch.json`.

**Обновление копии, сделанной до раскладки по папкам:** git не переносит `.env`, `db.sqlite3` и `media/` — их нужно переместить из корня в `backend/`, иначе Django возьмёт настройки по умолчанию и пустую базу. После каждого `git pull` — `migrate`.

### Docker: прод и тестовый стенд (`167.233.170.216`)
На сервере оболочка `fish` — перед выполнением команд переключаться в `bash`.

| Среда | Каталог и compose | URL / порт | Особенности |
|---|---|---|---|
| **Прод** | `/opt/chpucenter`, `docker-compose.prod.yml` | `chpucenter.com` (`127.0.0.1:8001`) | `.env.prod`, 3 воркера gunicorn, `/srv/chpucenter/*`, бот через `--profile bot` |
| **Стенд** | `/opt/chpucenter-staging`, `docker-compose.staging.yml` | `test.chpucenter.com` (`127.0.0.1:8002`) | `.env.staging` (Telegram пуст, `mock`), 2 воркера, basic auth nginx, красная плашка, без бота |

Выкладка: `db (healthy)` → одноразовый `migrate` (`deploy/entrypoint.sh release`: `migrate` + `createcachetable` + `collectstatic` + атомарная замена фронтенда) → `web`.
- Раскладка `backend/` + `frontend/` ручных шагов на сервере не требует; `docker-compose.prod.yml` обязан оставаться в корне `/opt/chpucenter` — иначе поднимется новая пустая база (`docs/DEPLOY.md`).
- Обновить стенд кодом: `cd /opt/chpucenter-staging && git pull && docker compose -f docker-compose.staging.yml up -d --build`
- Залить на стенд свежую копию прода: `bash /opt/chpucenter-staging/deploy/staging_refresh.sh`
- Правки `docker-compose.prod.yml` обязательно повторять в `docker-compose.staging.yml`, сохраняя отличия (`name`, `image`, порт, каталоги, `.env.staging`).

### Тесты и проверки (как в `.github/workflows/ci.yml`)
```bash
cd backend                                                 # venv активирован
# Бэкенд (SQLite, ~1 мин; под manage.py test включается быстрый MD5PasswordHasher):
python manage.py test --parallel 4
python manage.py test --shuffle 1                          # проверка независимости порядка

# PostgreSQL (обязателен для двухпоточных тестов гонок и select_for_update):
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/chpu python manage.py test --parallel 4

# Миграции, системные проверки и линтер:
python manage.py makemigrations --check --dry-run
python manage.py check                                     # для прода также: check --deploy
ruff check --select E9,F63,F7,F82 .                        # в CI ruff==0.8.6
cd ..

# Фронтенд и скрипты деплоя:
npm --prefix frontend run build
npm --prefix frontend run lint:css-vars
bash -n deploy/backup.sh deploy/restore_check.sh deploy/staging_refresh.sh && sh -n deploy/entrypoint.sh
```

---

## 3. Строгие правила бэкенд-разработки

### Оптимизация ORM
- **Никаких N+1:** в `ViewSet`/отчётах обязательно `select_related`/`prefetch_related`; вычисляемые флаги и агрегаты списков делать через `annotate`/`Exists`/`Subquery`/`GROUP BY`, не запросами в сериализаторе (страхуется `CaptureQueriesContext` в `sales/tests_list_queries.py` и `audit/tests_client_purchases_queries.py`).
- В отчётах и тяжёлых выборках использовать `only()`/`values_list()` (`sales/reporting.py`, `finance/reports/`); массовые вставки делать через `bulk_create()` (`InventoryLogLot`, `MaterialPriceTier`).
- После `lock_receipt()` или перезаписи связанных списков очищать кэш prefetch: `getattr(obj, "_prefetched_objects_cache", {}).clear()`.
- Регистронезависимые проверки уникальности кириллицы выполнять в Python (`.lower()`), а не `iexact` (SQLite не складывает регистр кириллицы, поведение разойдётся с PostgreSQL).

### Транзакционная целостность (склад, заказы, деньги)
- **`select_for_update()` = всегда `@transaction.atomic` на самой функции.** Нельзя полагаться на внешнюю транзакцию вызывающего: на PostgreSQL это 500, а на SQLite проходит молча. Контролируется AST-тестом `warehouse/tests_select_for_update.py`.
- **`select_for_update(of=("self",))` с `select_related`:** если `select_related` касается nullable FK (outer join), PostgreSQL требует `of=("self",)` (см. `warehouse/leftovers.py`, `warehouse/supplier_returns.py`, `warehouse/lot_correction.py`).
- **Детерминированный порядок блокировок:** при локе наборов строк (`Receipt`, `Roll`, `Leftover`, `OpeningBalance`) всегда указывать `.order_by("pk")` или `.order_by("received_at", "pk")` во избежание deadlock.
- **Единые точки мутации:**
  - остатки и партии менять только через `warehouse.stock.apply_stock_change()`, `warehouse.rolls` (`receive_lot`, `consume_area`, `consume_metres`, `restore_area`, `take_out`) и `warehouse.leftovers` (`lock_for_sale`, `resync`);
  - любые операции с чеками — только через `sales.sale_service` с обязательным `lock_receipt(receipt)` в начале транзакции;
  - списание ниже нуля запрещено (`InsufficientStock`, кроме `allow_negative=True` в инвентаризации); для онлайн-чеков всегда проверять `_stock_was_deducted(receipt)`.
- **Идемпотентность:** `checkout` и приём оплат поддерживают `Idempotency-Key` (`sales/idempotency.py`); ключ фиксируется в той же транзакции, что и операция.
- **Замок периода и даты:** любая мутация, влияющая на отчёты/склад, обязана вызывать `finance.periods.ensure_open()` / `ensure_month_open()`. Для дат использовать `finance.periods.local_day()` (`Asia/Bishkek`), а не `.date()` у UTC-datetime.
- **Числа и миграции:** деньги квантовать явно (`Decimal("0.01")`, строки чека вверх до целого сома), площади/остатки — 4 знака, `TransactionItem.quantity` — 3 знака (`ROUND_HALF_UP`). Изменение схемы и перенос данных — всегда **разными** аддитивными обратимыми миграциями.

### Валидация сериализаторов и границы API
- **Отклонять неизвестные и лишние поля:** input-сериализаторы заказов (`SaleItemInputSerializer`, `SaleCreateSerializer`, `RefundSerializer`) должны отбрасывать неизвестные ключи в `to_internal_value()` и несовместимые для типа позиции поля (`_reject_unused`) с 400 и понятным русским текстом.
- **Единая математика и нормализация:** десятичные числа нормализовать (`warehouse.numbers.normalize_numbers`), площадь/размеры в валидаторе считать той же функцией (`_area()`), что и сервис, с согласованным `decimal_places`.
- **Серверная проверка прав и скрытие закупочных цен:**
  - `ACCOUNTANT` блокируется от записи через `IsNotAccountant` / `IsAdminOrAccountantRead`, `INVESTOR` — ещё и `ApprovalMiddleware` (кроме согласий, входа и финансового пароля);
  - `purchase_price`, `cost_total`, `offcut_cost` возвращать только при `user.sees_money` (админ/бухгалтер/инвестор), складовщику — `None`;
  - ограничения по ручной цене, скидке, прошлым датам и гарантии проверять на сервере (`PricingSettings`, `ClientSettings`), даты операций — через `warehouse.serializers.check_op_day()` (не будущее, не старше 366 дней).
- **Безопасность и запрет голого CRUD:** загрузку изображений вести через `SafeImageField` (до 10 МБ, 64 Мп, проверка Pillow, UUID-имя); голый `POST /api/sales/receipts/` закрыт (405, только `/checkout/`).

---

## 4. Статус и план действий (сверено с кодом 2026-12-19)

**`main` = `6b94fc5`**, локально совпадает с `origin/main`. Вошли Финансы v3, роль «Инвестор», раскладка по папкам, раздел «Инструкция» и дизайн «Рабочий планшет». Полный прогон на SQLite: 2574 теста, 7 пропущено, ошибок нет.

**Версии прода и стенда здесь не проверялись.** Последние известные: прод `7ce458d`, стенд `210e7d3`. Перед выкладкой смотреть `git rev-parse --short HEAD` на сервере.

**Не в git:** `AGENTS.md`, `docs/user-guide/`, `historical_audit/`, `Инструкция ЧПУ Система.pdf`, правки `.claude/launch.json` (`guide-backend`/`guide-frontend`).

### 1. Выкладка и инфраструктура
- Сначала стенд, затем прод — по чек-листу `docs/DEPLOY.md`, с копией базы. Миграций относительно `602ea70` — 12.
- Проверить `.env.prod`: `FINANCE_PASSWORD` не `finance123`, `TRUSTED_PROXY_COUNT=1` (`Q-28`, `Q-30`).
- `167.233.170.216` ждал перезагрузки (`System restart required`) — уточнить и сделать в тихое время.
- За владельцем: две ошибочные инвентаризации «Акрил салатовый» от 08.09 на проде (партии 27 и 57, 102 323 сом).

### 2. Баги из `docs/user-guide/QUESTIONS.md` (134 пункта, номера строк там — до раскладки)
**Исправлены:** `Q-1…Q-5` (`602ea70`).

**Подтверждены чтением кода:**
- `Q-31` — `running_meters`/`used_width` принимают 2 знака после запятой (`sales/serializers.py`).
- `Q-6` — `clients/merge.py` не переносит скидку, лимит долга, ИНН и телефон удаляемой карточки.
- `Q-7` — сервер отдаёт верный долг (`/api/customer/summary/`), но плитка «Мой долг» в `CustomerOrders.jsx` складывает только заказы.
- `Q-11` — удалённую трату по расписанию следующий запуск создаёт снова; `Q-10` — смена её месяца задваивает трату (`finance/recurring.py`). При GET отчёты в базу не пишут: интерфейс вызывает `POST /api/finance/recurring/run/`.
- `Q-15` — `warehouse/supplies.py` не передаёт `site` в `receive_lot()`.
- `Q-23`, `Q-24` — `setSqmPrice`/`setPiecePrice` в `Catalog.jsx`.
- `Q-29` — у `FinanceUnlockView` нет своего ограничения попыток.
- `Q-40` — `canPay` в `StoreReceipts.jsx` не смотрит на настройку `storekeeper_takes_debt`.
- `Q-47` — осталась ссылка `/admin/clients` в `Receipts.jsx`; «Сверка» в `HeadlineTiles.jsx` исправлена для `/acc`, но не для `/inv`.
- `Q-50` — в `ru.json` и «Кладовщик», и «Складовщик»; в `run_customer_bot.py` осталось «Cloude».

**Перепроверить перед работой** (код с тех пор менялся): `Q-8`, `Q-18`, `Q-19`, `Q-25`, `Q-26` и остальные пункты списка.

### 3. Руководство пользователя
- `docs/user-guide/` описывает интерфейс до Финансов v3 и нового дизайна: тексты и скриншоты устарели. Встроенная «Инструкция» (`frontend/src/pages/guide/`) новее.
- Демо-база `docs/user-guide/tools/demo/demo.sqlite3` не мигрирована. Пересъёмка: пересоздать её (`seed_demo.py`), затем `bash docs/user-guide/tools/shots/all.sh` (гл. 10 строго последней) и `node docs/user-guide/tools/build.mjs`. На новом коде сценарии съёмки не проверялись.
- После исправления бага обновлять связанное правило в `QUESTIONS.md`; при смене поведения — `docs/DECISIONS.md`, `docs/HANDOVER.md`, `docs/ИНСТРУКЦИЯ.md` и темы встроенной инструкции.
