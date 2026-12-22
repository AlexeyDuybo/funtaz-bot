# Локальная настройка Funtaz

Только тестовое окружение. Не присылайте ключи в чат. На текущей машине зависимости установлены, приватный файл `.env` и каталог для ключа уже созданы. Начните с шага 1.

На новой машине нужны Git, Node.js 24 и npm. Из корня проекта:

```sh
npm ci
git config core.hooksPath .githooks
(umask 077; mkdir -p "$HOME/.config/funtaz"; test -e .env || cp .env.example .env)
git check-ignore .env
```

Последняя команда должна вывести `.env`. Заполняйте файл локально в редакторе. Не копируйте его целиком в Worker: учётные данные клиента Telegram нужны только локальным тестам.

## 1. Cloudflare

Войдите в [Cloudflare](https://dash.cloudflare.com/) через браузер из терминала проекта:

```sh
npx wrangler login
npx wrangler whoami
```

Проверьте, что это аккаунт для тестов. Если аккаунтов несколько, уточните целевой до создания ресурсов. Отдельный токен в файле не нужен. Worker и D1 пока создавать вручную не требуется.

## 2. Telegram

В BotFather включите Bot Management Mode у управляющего бота. Сохраните его токен в `TELEGRAM_MANAGER_BOT_TOKEN`. Для всех четырёх дочерних ботов включите Bot-to-Bot Communication. Порядок в `ids`: `funtaz_test_bot`, `funtaz_tester_bot`, `funtaz_mechanic_bot`, `funtaz_stranger_bot`. Только приложение принимает webhook, три остальных бота используют getUpdates.

На этой машине уже есть приватный `.secrets/test.json`. Для другой машины перенесите его защищённым способом (каталог 700, файл 600). Поля: `ids` — числовые ID из managed_bot в указанном выше порядке, `secret` — случайный 32-байтный секрет webhook в hex, `sheet` — ID разрешённой тестовой таблицы. Не добавляйте файл в Git.

Для ручной приёмки администратор выдаёт одноразовое приглашение через «Ещё» → «Добавить сотрудника». Используйте вымышленные имена. Получатель открывает ссылку и нажимает «Старт». Добавлять ID человека в конфигурацию не нужно: `TESTER_ID` ограничивает только ботов. Не меняйте тестовых ботов и не выполняйте ручные действия во время E2E. При включённых подписках будут приходить уведомления о тестовых отметках.

## 3. Google Sheets

1. В [Google Cloud](https://console.cloud.google.com/) выберите или создайте проект для тестов и включите [Google Sheets API](https://console.cloud.google.com/apis/library/sheets.googleapis.com).
2. Создайте [сервисный аккаунт](https://console.cloud.google.com/iam-admin/serviceaccounts) для тестов без административных ролей проекта. В разделе **Keys → Add key → Create new key → JSON** скачайте ключ.
3. Переместите JSON из загрузок в `~/.config/funtaz/google-service-account-test.json` вне репозитория. Ограничьте доступ: `chmod 600 ~/.config/funtaz/google-service-account-test.json`. В `GOOGLE_SERVICE_ACCOUNT_FILE` укажите полный путь без тильды (на этой машине уже заполнен).
4. Создайте [пустую таблицу](https://sheets.new/) «Funtaz TEST». Предоставьте адресу сервисного аккаунта (`client_email`) право редактора только на эту таблицу. Не включайте публичный доступ.
5. Из URL вида `https://docs.google.com/spreadsheets/d/ID/edit` перенесите только часть `ID` в `GOOGLE_TEST_SPREADSHEET_ID`, не номер листа `gid`.

## Локальная проверка

- `npm run test:integration` — проверка типов, Workers Runtime, локальная D1.
- `npm test` — локальные проверки, миграции, деплой в funtaz-test, регистрация webhook и E2E. Меняет тестовые данные.
- `npm run test:e2e` — повтор E2E на уже развёрнутом Worker. Проверка читает листы после автоматической синхронизации. При деплое ключ сервисного аккаунта и адрес передаются как секреты тестового Worker. Используйте отдельную таблицу: Worker управляет листами «Сейчас», «История», «Аудит».
- `npm run chat -- /status` или `npm run chat -- '🟢 Пришёл — Цех №1'` — запрос от тестового администратора. Для других ролей: `npm run chat -- /status mechanic` или `npm run chat -- /status stranger`. Не запускайте одновременно с тестами.
