# Тест приёма голоса из Discord

Тест на `discord.js` и `@discordjs/voice`: самостоятельный запуск или передача
реплик в существующий чат SOW с параметром `-Sow`. Текстовый Discord-бот не меняется.

## Локальная конфигурация

Все команды ниже выполняются из корня репозитория. Создайте локальный
`config.json` из шаблона, если рабочего файла ещё нет:

```powershell
if (-not (Test-Path '.\tools\discord-voice-test\config.json')) {
    Copy-Item '.\tools\discord-voice-test\config.example.json' '.\tools\discord-voice-test\config.json'
}
```

В `config.json` замените `voiceChannelId` на ID нужного голосового канала,
а `allowedUserIds` — на два разных ID участников. Все ID должны быть строками
из 17–20 цифр. Значения в `config.example.json` вымышленные.
Рабочий `config.json` игнорируется Git; в коммит входит только шаблон.
Токен в конфигурацию не добавляйте: он передаётся через `DISCORD_BOT_TOKEN`.

Скрипт входит в этот канал с `selfDeaf: false`, `selfMute: true`,
`daveEncryption: true`. Подписки на звук создаются только для двух указанных ID,
когда участник и бот находятся в заданном канале. При перемещении бота в другой
канал, исключении или разрыве голосового подключения скрипт завершается.
Команд для смены канала и обработчиков текстовых сообщений нет.

## Запуск в PowerShell

Укажите существующий Python с установленными Faster-Whisper, NumPy и SciPy
(для тестов моста также нужны PyQt6 и aiohttp). Пути Python по умолчанию нет:
используйте `-PythonPath` или переменную `SOW_PYTHON`.

```powershell
$pythonPath = 'C:\Path\To\Python\python.exe' # замените на путь к своему Python
```

Токен вводится скрыто и передаётся только через переменную окружения процесса;
файл с токеном создавать не нужно.

```powershell
$env:DISCORD_BOT_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Discord bot token' -AsSecureString)).Password
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\tools\discord-voice-test\run.ps1' -PythonPath $pythonPath
```

Боту нужны права **View Channel** и **Connect** в указанном голосовом канале.
Используются только intents `Guilds` и `GuildVoiceStates`; Message Content не нужен.
Для остановки нажмите **Ctrl+C**.

## Сквозной тест с SOW: ручной ответ NPC

1. Откройте корень репозитория в VS Code и
   запустите профиль **Soul of Waifu: main.py** через **F5**. Если SOW уже запущен,
   перезапустите отладку: в профили добавлен `SOW_DISCORD_VOICE_BRIDGE=1`.
2. В **Models Hub → My models** запустите нужную локальную модель и дождитесь
   готовности. Используется штатный Local LLM сервер SOW (`127.0.0.1:48596`).
3. Откройте обычный чат нужного NPC с провайдером **Local LLM**. Для этого теста
   используется обычный чат персонажа, без Soul Stage и автоматического voice/call-режима.
4. В отдельном PowerShell запустите адаптер:

   ```powershell
   $env:DISCORD_BOT_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Discord bot token' -AsSecureString)).Password
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\tools\discord-voice-test\run.ps1' -PythonPath $pythonPath -Sow
   ```

5. Произнесите реплики в указанном голосовом канале с двух разрешённых аккаунтов.
   После паузы и распознавания в поле ввода SOW появятся отдельные строки
   `Discord ID → текст`. Уже набранный текст мастера сохраняется.
6. Мастер проверяет/редактирует черновик, при необходимости дописывает инструкции
   и нажимает существующую кнопку **Отправить** (или Enter). Только это действие
   отправляет черновик выбранному NPC через существующий чат и запускает его ответ
   на локальной модели. До отправки реплики находятся в черновике, а не в истории.

Отдельного переключателя Manual в обычном чате нет: применён ручной запуск
существующей отправкой сообщения. Мост не нажимает кнопки, не вызывает генерацию
и не возвращает ответ в Discord. Во время генерации новые завершённые реплики
ожидают освобождения чата (до 180 секунд), чтобы штатная очистка поля ввода
не стёрла следующий черновик. Очередь доставки ограничена 64 репликами.

Адаптер привязывается к выбранным NPC и чату при старте. Перед сменой NPC/чата
или перезапуском SOW остановите адаптер и запустите его снова. Ошибка доставки
выводится в терминал; текст также остаётся в терминальном выводе.

Мост SOW слушает только `127.0.0.1` на свободном порту, проверяет канал и
allowlist повторно. Для локального соединения создаётся отдельный случайный ключ
в `.runtime-cache/discord-voice-bridge.json`; Discord-токен для этого не используется.
Без переменной `SOW_DISCORD_VOICE_BRIDGE=1` при запуске SOW мост не включается.

Для проверки SOW без подключения к Discord можно выполнить:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\tools\discord-voice-test\run.ps1' -PythonPath $pythonPath -Test -Sow
```

Эта команда проверяет ограничения, создаёт две синтетические реплики в памяти,
распознаёт их и добавляет в черновик уже открытого чата SOW. ID для подключения
к SOW загружаются из локального `config.json`, а не из тестовых фикстур. Токен не нужен.
После неё мастер сам нажимает **Отправить** для проверки ответа NPC.

Результат адаптера в stdout:

```text
222222222222222222 → Пример распознанной реплики.
333333333333333333 → Ответ второго участника.
```

Служебные сообщения идут в stderr. Пустая речь не выводится. Токен не выводится,
не читается из конфигурации SOW и не передаётся процессу распознавания.

## Журнал первой тестовой сессии

При принятии реплики `DiscordVoiceBridge.receive` публикует `SessionEvent` в
`SessionEventBus`. Обязательный первый подписчик — журнал `SessionJournal` — сохраняет
событие в `.soul/session-journal.sqlite3`. Используется SQLite из стандартной библиотеки Python,
без нового сервера и зависимостей. Файл находится среди данных SOW и игнорируется Git.
На этом шаге фиксированы `campaign_id = "test-campaign"` и
`session_id = "test-session"`; они сохраняются между запусками SOW.

Контракт соответствует FR-08 ТЗ MVP:

| Поле | Значение для реплики |
| --- | --- |
| `event_id` | ID, уже созданный адаптером; сохраняется при повторах доставки |
| `campaign_id`, `session_id` | Тестовая кампания и сессия |
| `type` | `speech.transcribed` |
| `source` | `discord_voice` |
| `occurred_at` | Время первого PCM-пакета данной реплики, до STT, в UTC |
| `received_at` | Время входа принятого запроса в `receive`, по часам SOW, в UTC |
| `actor_id` | ID игрового Actor из привязки; иначе `null` |
| `payload` | `{"discord_user_id": "…", "text": "исходный текст STT"}` |
| `schema_version` | `1` |

`occurred_at` измеряется локальными часами компьютера адаптера при приёме аудио,
а не часами Discord или микрофона участника. Это не гарантированная общая временная
шкала разных источников. Метка передаётся в `POST /utterances` как ISO 8601 с часовым
поясом; запрос без неё отклоняется с 400. Обновлённый адаптер передаёт её сам.
Повторы из-за занятой генерации или временной ошибки SQLite сохраняют исходные
`event_id` и `occurred_at`. `received_at` задаёт SOW, а не отправитель.

Сначала запись фиксируется транзакцией SQLite, затем текст добавляется в обычный
черновик. Исходный текст в журнале сохраняется полностью; в черновике пробелы и
переносы нормализуются как прежде. Мастер редактирует черновик и отправляет его
существующей кнопкой **Отправить**. Журнал входящих событий и история чата независимы:
редактирование черновика не меняет исходную запись, генерация автоматически не запускается.

Уникальный ключ `event_id` исключает повторную запись, в том числе после перезапуска.
Повторный запрос получает `status: "duplicate"`, исходное событие не перезаписывается,
в черновик повторно ничего не добавляется. Журнал хранит порядок принятия событий;
поздний результат STT сохраняет своё исходное `occurred_at`.
Невалидные запросы, несовпадение NPC/чата, занятая генерация и полный черновик не
добавляют запись. При ошибке записи возвращается повторяемая ошибка 503,
черновик не меняется. Адаптер повторяет доставку в пределах прежних 180 секунд.

Чтобы задать известную привязку, добавьте в локальный `config.json` необязательный
словарь `actorBindings`, например `"actorBindings": {"222222222222222222": "foundry-actor-id"}`,
и перезапустите мост SOW. ID в примере вымышленный. Привязка не выводится из выбранного
NPC: Discord ID говорящего всегда остаётся в `payload`. Пока словарь не задан или пуст,
`actor_id` равен `null`.

Прочитать сохранённый журнал можно даже при выключенном SOW, из корня репозитория:

```powershell
& $pythonPath -B -m app.utils.session_journal
```

Команда выводит JSON с `campaign_id`, `session_id` и массивом `events`. Для отдельного
файла можно передать `--database 'путь\journal.sqlite3'`. Чтение не создаёт отсутствующую
базу. Программный доступ: `read_session_events()` из `app.utils.session_journal`.

При запущенном мосте тот же журнал доступен через аутентифицированный
`GET /session-events` независимо от открытой страницы UI:

```powershell
$bridge = Get-Content '.\.runtime-cache\discord-voice-bridge.json' -Raw | ConvertFrom-Json
Invoke-RestMethod -Uri ($bridge.url + '/session-events') -Headers @{ Authorization = 'Bearer ' + $bridge.token } |
    ConvertTo-Json -Depth 10
```

## Session Event Bus и тестовая смена сцены

Для настоящих активаций сцен Foundry v14 используется модуль
[`tools/foundry-sow-bridge`](../foundry-sow-bridge/README.md). Его маршрут
`POST /foundry/events` проверяет тот же Bearer-токен и публикует событие в тот же
экземпляр шины, что и Discord. Инструкция установки и настройки CORS находится
в README модуля. `MockVttAdapter` ниже остаётся способом тестирования без Foundry.

`app.utils.session_event_bus.SessionEventBus` обслуживает одну активную кампанию и
сессию. Он принимает существующий `SessionEvent`, сначала фиксирует его в журнале,
затем последовательно вызывает зарегистрированные через `subscribe(handler)` обработчики.
Параметр `event_type="scene.changed"` ограничивает подписку одним типом события.
На этом шаге обработчики синхронные и выполняются в текущем потоке; они предназначены
для быстрой локальной обработки. LLM и STT через обработчики шины не запускаются.

`publish(event)` возвращает `True` для нового события и `False` для дубля.
Дедупликация опирается на уникальный ключ SQLite, поэтому действует и после
перезапуска. Дубли не доставляются последующим подписчикам. Шина отклоняет события
чужой кампании или сессии. Ошибка журнала передаётся адаптеру для повтора доставки;
ошибка последующего подписчика логируется и не мешает остальным обработчикам или
добавлению принятой реплики в ручной черновик. Автоматического повтора подписчиков нет.

`MockVttAdapter` из `app.utils.mock_vtt_adapter` публикует одно событие
`type="scene.changed"`, `source="mock_vtt"` с переходом `mock-tavern` → `mock-market`.
В `payload` находятся `previous_scene_id`, `scene_id` и `scene_name`.
Адаптер берёт кампанию и сессию у переданной шины. Чтобы использовать тот же экземпляр
шины, что и мост Discord, передайте `voice_bridge.event_bus`:

```python
from app.utils.mock_vtt_adapter import MockVttAdapter

mock_vtt = MockVttAdapter(voice_bridge.event_bus)
mock_vtt.publish_scene_change()  # True при первой публикации
mock_vtt.publish_scene_change()  # False: тот же event_id
```

Явный запуск тестового события из корня репозитория, без Discord и UI:

```powershell
& $pythonPath -B -m app.utils.mock_vtt_adapter
& $pythonPath -B -m app.utils.session_journal
```

CLI создаёт отдельный экземпляр шины с теми же `test-campaign`, `test-session` и
файлом SQLite, что у моста SOW. Поэтому в журнале одной сессии видны и Discord-реплики,
и смена сцены. Повторный запуск mock-команды возвращает `status: "duplicate"`:
тестовый ID `mock-vtt-scene-change-1` фиксирован. Для временной базы обеим командам
можно передать `--database 'путь\journal.sqlite3'`. В коде адаптеру можно явно задать
другой `event_id`. Mock-события при запуске SOW автоматически не создаются.

Существующий `run.ps1 -PythonPath $pythonPath -Test` проверяет общий поток двух
адаптеров, чтение обоих событий из SQLite, повторную доставку и перезапуск,
сохранение черновика и отсутствие автоматической генерации.

## Обработка аудио

Каждый участник получает отдельный Opus-декодер и буфер PCM16, 48 кГц, stereo.
Реплика завершается после 800 мс тишины; непрерывная речь делится на части по
20 секунд. Фрагменты короче 250 мс отбрасываются.

Один постоянный Python-процесс обрабатывает реплики последовательно. Stereo
усредняется до mono и пересчитывается с 48 до 16 кГц через `scipy.signal.resample_poly`.
Faster-Whisper вызывается с `device="cpu"`, `compute_type="int8"`, VAD и
`condition_on_previous_text=False`, чтобы контекст разных реплик не смешивался.
CTranslate2 сообщает этот режим CPU как `int8_float32`.

Аудио передаётся по stdin в двоичных кадрах, хранится в RAM и не записывается
в WAV, OGG, временные файлы или логи. Ошибки дешифрования/Opus приводят к
отбрасыванию текущей реплики. Очередь ограничена восемью репликами вместе с
обрабатываемой; при переполнении новая реплика отбрасывается с сообщением в stderr.

## Локальные зависимости

Установлены в папке этого теста; глобальный PATH не изменён:

| Компонент | Версия |
| --- | --- |
| Переносимый Node.js | 24.23.0 |
| discord.js | 14.28.1 |
| @discordjs/voice | 0.19.2 |
| @snazzah/davey | 0.1.12 |
| opusscript | 0.1.1 |
| Faster-Whisper в существующем Python | 1.2.1 |
| CTranslate2 в существующем Python | 4.9.1 |
| NumPy / SciPy | 1.26.4 / 1.13.1 |

Node.js скачан с `nodejs.org`; SHA-256 архива проверен по официальному
`SHASUMS256.txt`. Версии npm зафиксированы в `package-lock.json`.
Некоторые зависимости выводят свою внутреннюю версию opusscript как `0.0.8`;
версия установленного npm-артефакта в lock-файле — `0.1.1`.
FFmpeg и нативный компилятор для этого звукового тракта не нужны.

Путь Python можно также передать через окружение:

```powershell
$env:SOW_PYTHON = $pythonPath
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\tools\discord-voice-test\run.ps1' -Test
```

Модель `small` берётся только из существующего локального кэша:
`.runtime-cache\huggingface\hub\models--Systran--faster-whisper-small`.
Скачивание модели запрещено (`local_files_only=True`, `HF_HUB_OFFLINE=1`).
Также проверяется стандартный кэш Hugging Face и кэш из `HF_HOME`.
При переносе окружения можно передать `-PythonPath` и `-ModelPath` (папку
локальной модели с `model.bin`, `config.json`, `tokenizer.json`). Язык по умолчанию
определяется автоматически; для русского можно добавить `-Language ru`.

Если npm-зависимости удалены, восстановление из lock-файла:

```powershell
$nodeDirectory = Join-Path $PWD 'tools\discord-voice-test\.runtime\node-v24.23.0-win-x64'
& "$nodeDirectory\node.exe" "$nodeDirectory\node_modules\npm\bin\npm-cli.js" ci --prefix '.\tools\discord-voice-test' --no-fund --no-audit
```

Если переносимого Node.js нет, `run.ps1` использует системный `node.exe`;
для зафиксированного `@discordjs/voice` требуется Node.js >=22.12.

## Проверки без Discord

Токен не нужен. Проверяются загрузка нативного DAVE, создание MLS key package,
Opus encode/decode, загрузка локальной модели CPU/INT8 и передача тишины в Whisper:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\tools\discord-voice-test\run.ps1' -PythonPath $pythonPath -Check
```

Тесты ограничений по ID/каналу, разделения реплик и размеров буфера, локального
HTTP-моста и отсутствия автоматической генерации, а также
полный тест двух синтетических реплик через Windows Speech → Opus → PCM →
настоящий Faster-Whisper (без аудиофайлов):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\tools\discord-voice-test\run.ps1' -PythonPath $pythonPath -Test
```

Обычный `-Test` использует вымышленные ID и не зависит от рабочего `config.json`.
Модульные тесты также не используют локальный allowlist. Тестовый вывод обозначает
говорящих как `Speaker 1` и `Speaker 2`, без печати их ID.

Локальные проверки не подтверждают живое DAVE-согласование с сервером Discord.
Для него нужны действительный токен, права бота и участники в голосовом канале.
Разработчики `@discordjs/voice` предупреждают, что приём аудио не документирован
Discord и стабильность его поддержки не гарантируется.

Источники: [@discordjs/voice 0.19.2](https://github.com/discordjs/discord.js/blob/main/packages/voice/CHANGELOG.md),
[параметры DAVE](https://discord.js.org/docs/packages/voice/0.19.2/CreateVoiceConnectionOptions%3AInterface),
[Faster-Whisper](https://github.com/SYSTRAN/faster-whisper).
