# [IM.codes](https://im.codes)

[English](../README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [Español](README.es.md) | [Русский](README.ru.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

📖 **[Полное онлайн-руководство →](https://im.codes/guide/ru.html)**

**Управлять десятками проектов, задач, устройств и ИИ должно быть так же просто, как дышать.**

> Хватит чатиться с одним ИИ. Командуйте ИИ-отрядом.<br>
> Один workbench — каждая модель и каждая машина под вашим контролем.<br>
> — IM.codes

IM.codes — это **self-hosted, с доступным исходным кодом и полностью бесплатный для личного использования** **AI Agent IM** workbench для ведения 5–10 параллельных проектов на нескольких машинах — и **на 100% саморазвиваемый (self-bootstrapped)** (создаётся, тестируется и выпускается в самом IM.codes). **Кодинг — лишь один из сценариев:** эксплуатация серверов, Office Cloud Docs (`DOCX`/`XLSX`/`PPTX`), планировщик задач и **`Remote Computer Use (RCU)`** работают в том же самом цикле. **Нейтральная платформа без vendor lock-in:** память, правила, документы и инструменты остаются у вас — меняйте любого ИИ-провайдера в один клик, как заправку. Превратите любой мини-ПК или недорогой VPS в **24×7 ИИ-робота**: пока устройство есть на Земле, установите **Управляемый узел** и управляйте им через **Remote Computer Use (RCU)**. **Прямое подключение по нативным протоколам SDK и ACP** работает с 18+ ИИ-движками ([Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code, CodeBuddy и др.).

> **Примечание:** Это перевод. **Английский README (`../README.md`) является канонической версией.** При расхождениях приоритет у английской версии.

> **Отказ от ответственности:** Это активно развиваемый личный проект с открытым исходным кодом (source-available). Нет гарантий, SLA и обещаний стабильности, безопасности или обратной совместимости. Используйте на свой страх и риск.

## Как это работает вживую

### 01 · Глобальный режим задач и кросс-вендорный аудит P0

Сформулируйте цель в чате — главное окно декомпозирует задачу, запускает дочерние окна с общей памятью, ловит реальные P0 через независимый аудит, автоматически дорабатывает и сдаёт только после зелёных тестов.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/01-global-task-mode-auto-loop.gif"><img src="../landing/media/01-global-task-mode-auto-loop.gif" width="100%" alt="Глобальный режим задач и кросс-вендорный аудит P0" /></a>
</p>

### 02 · Автобалансировка 7-дневных квот между серверами

Автоматически сканирует живую 7-дневную квоту по всем серверам и аккаунтам (даже разным пользователям ОС на одной машине), сохраняет одобренную топологию в Project Identity и отправляет новые задачи на наименее загруженный хост.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/02-multi-server-7d-quota-balance.gif"><img src="../landing/media/02-multi-server-7d-quota-balance.gif" width="100%" alt="Автобалансировка 7-дневных квот между серверами" /></a>
</p>

### 03 · Смартфон как главный пульт: Чаты и задачи → Remote Computer Use (RCU) → 4K рабочий стол

Оставьте компьютер дома: (1) смотрите все чаты и задачи на всех машинах, (2) ставьте задачи и запускайте **Remote Computer Use (RCU)** откуда угодно, (3) открывайте встроенный бесплатный **4K удалённый рабочий стол (`AIDesk`)** по требованию.

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/media/03-phone-first-4k-rd-ocu.gif"><img src="../landing/media/03-phone-first-4k-rd-ocu.gif" width="100%" alt="Смартфон как главный пульт: Чаты и задачи, Постановка и 4K рабочий стол" /></a>
</p>

## Почему IM.codes: 7 ежедневных инженерных проблем и их решения

Когда каждый день приходится вести несколько репозиториев, машин и ИИ-агентов, обычные чат-обёртки и SSH-терминалы быстро перестают справляться. Вот 7 реальных болей, которые IM.codes закрывает в одном окне — для кода, ops, документов Office и автоматизации рабочего стола:

### 1. 5–10 параллельных проектов превращаются в 30 хаотичных окон
**Решение:** Поставьте цель в чате — **Главное окно (Brain)** читает контекст, декомпозирует задачи и создаёт или переиспользует **полноценные дочерние окна с общей живой памятью** (НЕ одноразовых слепых саб-агентов с амнезией) для параллельной разработки и аудита. **Глобальный режим задач** служит единым табло прогресса по всем машинам, а **агрегированное рабочее пространство** собирает активные проекты так, чтобы **с первого взгляда было видно, что выполняется, что застопорилось и что завершено**. Перетаскиваемые вкладки, нативный **Split View** и синхронизируемые **закрепляемые панели** держат всё в порядке.

### 2. Изолированная память, амнезия после сжатия и тяжёлая передача задач
**Решение:** Только финальные ответы `assistant.text` превращаются в структурированную память **проблема → решение** (без мусора из логов) с локальными мультиязычными эмбеддингами и `pgvector` на сервере. Видимые карточки автоматически синхронизируются между **главными и дочерними окнами, проектами, серверами и провайдерами** (с опциональной облачной синхронизацией и командным контекстом). **4-уровневая системная идентичность** (пользователь / проект / сессия / пара — не сжимается и не игнорируется); рекомендуем одно главное окно на проект. Мгновенная передача **`/handoff`**, импорт **BYOK** в один клик, установка MCP из чата и `npx skills add`. а **межсерверное чтение истории чатов** и закрепление сообщений делают передачу задач мгновенной.

### 3. Изолированные серверы, агенты и неравномерные недельные квоты
**Решение:** Нативная локальная и кросс-серверная связь: **`imcodes send`** отправляет сообщения в любое окно на **локальной машине** с `--callback` / `--callback-meta` / `--callback-doc` для внешних вебхуков (`--reply` — только для внутренних сессий), а **`collab_send`** работает между серверами — с предохранителями. **Автобалансировка 7-дневных квот** и **failover в Execution Pool** перераспределяют нагрузку по 18+ нативным SDK-провайдерам (меняйте провайдера легко, как заправку, без vendor lock-in, сохраняя **Remote Computer Use (RCU)** 24×7 на любом мини-ПК или VPS). Даже на **одной машине** можно завести разных системных пользователей под разные аккаунты для автобалансировки квот. Подключайте алерты и расписание через **Script-сессии** и **автономный Cron** (`cron_create` / `cron_list` / `cron_update` / `cron_delete`, `cron_*_self`) с пульсом наблюдения — поставили задачу и можно спокойно спать.

### 4. ИИ сам проверяет свои ответы, а задачи конфликтуют на общих тестовых машинах
**Решение:** Флагманский Brain декомпозирует цели в Brief с зависимостями и чек-листом `[ ][ ]` (`pair_create`, `pair_task_update`), запускает изолированные **git worktree** с кросс-вендорными парами **`Executor × Auditor`** до сходимости `PASS` / `REWORK` (`pair_verdict`). **Рекомендуемая спокойная связка:** флагманский Brain (напр. **Antigravity** или **Claude**) + независимый аудитор **Codex** (Brain может временно заменить застрявшего аудитора при необходимости) — задайте цель, выпейте кофе и дождитесь зелёного результата. **Блокировки общих ресурсов** (`pair_resource_claim`) предотвращают коллизии на тестовых VM, GPU и каталогах. Для обычных задач — **Pair**, для долгих проектов — спецификационный **OpenSpec**, для сложных тупиков — мультимодельный круглый стол **Team** (`audit` / `review` / `discuss` / `brainstorm`, `@@all(config)`), плюс **Supervised Execution** (`off` / `supervised` / `supervised_audit`).

### 5. Управление и ИИ, и компьютерами на разных машинах — даже через океан
**Решение:** **Смартфон обладает полным функционалом десктопа — компьютер можно оставить дома:** **(1)** видите все чаты и задачи на всех машинах, **(2)** ставите и одобряете задачи голосом или текстом с **«Одобрить рекомендованное» на экране блокировки iOS**, **(3)** открываете встроенный бесплатный **4K удалённый рабочий стол (`AIDesk` / `AIDesk.to`)** по требованию с виртуальной мышью и **стеной до 16 машин** (на скриншотах 4 плитки). Синхронизируется в реальном времени с десктопом, вебом, iPad и **iPhone Duo / складными экранами**, плюс **Apple Watch** на запястье. Машины за NAT подключаются через лёгкий Rust `imcodes-edge` как **Управляемые узлы** без белого IP и VPN. Через `^` / `^^(nodeId)` доступны `exec_remote`, файлы, **[`Remote Computer Use (RCU)`](https://github.com/im4codes/remote-computer-use)** (`computer_use_call`) с **деревом UI ОС и пакетным выполнением** (развитие [Open Computer Use](https://github.com/iFurySt/open-codex-computer-use), Leo, MIT) и loopback CDP браузер; P2P на `NAT1–NAT3`, реле на `NAT4`.

### 6. Проверка кода, Git Diff и `localhost` превью вдали от рабочего места
**Решение:** Полноценный **файловый браузер и Git Changes** на мобильных и в вебе: дерево файлов, загрузка/скачивание, миниатюры с lightbox, цветной diff `+`/`-`, подсветка синтаксиса, безопасный HTML-превью и автообновление раз в 5 сек. **Прокси-превью `localhost` через WebSocket** поддерживает HMR/hot-reload без сторонних туннелей. Также встроены **проброс TCP-портов** (`port_forward_*`) и **OTA-обновление демонов в один клик**.

### 7. Забытые IP серверов, разрозненные ранбуки и безопасный доступ команды
**Решение:** Сохраняйте личные **псевдонимы хостов** и вставляйте их через `;` / `;;(name)` (синхронизируются и раскрываются вне контекста) — больше не нужно запоминать IP. Храните спецификации, ранбуки и AI Skills рядом с кодом в **Cloud Docs + ONLYOFFICE / Collabora Online (WOPI) + DocBuilder** (`&` в чате и MCP `cloud_docs` для DOCX/XLSX/PPTX/Markdown в том же цикле ИИ). Делитесь командными машинами, управляемыми узлами, сессиями и документами в реальном времени с ролями **`viewer` / `participant`** и отзывом в один клик, изолируя личные и домашние устройства в приватных группах.

## Что нового (v1.2 · 2027-01)

- **Mini-Apps Runtime и синхронизированные закладки (кнопка `🌐` Локальный веб‑предпросмотр → Закладки):** Закладки (`local_preview_bookmarks_manage`) и карточки Mini-Apps находятся внутри **кнопки `🌐` (Локальный веб‑предпросмотр) справа вверху → Закладки**. Node.js-приложения под управлением Daemon (`127.0.0.1:18400–18999`), живой индикатор состояния, панель управления (Обзор, Логи, AI Schema, Запуск/Стоп/Перезапуск, Бэкап до 4 МБ, Удаление), **кросс-серверный деплой** (сохранение данных + автооткат, без управляемых узлов), CLI `imcodes apps` и MCP `mini_apps_manage`. **Готовность к ИИ по умолчанию (без отдельного запроса):** Каждое Mini-App, созданное ИИ, автоматически открывает локальные loopback HTTP/JSON API и `GET /api/schema` для собственного ИИ IM.codes (управление из чата) — без дублирующего чата ИИ и прямого клиента LLM API в UI. Установленные Mini-Apps **автоматически индексируются для LLM**: создав **ИИ-учёт расходов**, позже в любом чате достаточно написать *«запиши 500 ₽ за обед»* — ИИ сам прочитает `/api/schema` и обновит данные по локальному HTTP.
- **OPC 2.0 и Совет:** Верхний **Офис председателя**, мастер за 30 с, 6 отраслевых схем, `org_units_manage`, **Совет** (`advisory_council_manage`, `general_3` / `lightweight_1`, слепое голосование) и визуальные ворота качества.
- **Центр памяти (4 вкладки) и знания в 3 слоя:** `memory_manage` для 3-уровневой важной памяти (общий бюджет 25,000 токенов / минимум 4,000 токенов), асинхронное сжатие 4-в-1, **история 15 версий профиля** и **подключение документов в 3 слоя** (L0/L1 без LLM + гибридный RAG L2).
- **Мобильный суперассистент и Live Control:** Android SMS/уведомления только для чтения + защита OTP, iOS Команды AppIntents, обратные действия (**iOS < 26** автоматический fallback будильника) и голосовой/видео **Live Control** (barge-in, камера/экран, WebRTC P2P DataChannel, локальный захват в ПК-приложении).

## Было vs IM.codes

| Параметр | Обычные мульти-окна ИИ | IM.codes |
|---|---|---|
| **Хаос окон** | 30+ вкладок и чатов, неясно, что зависло | Единое рабочее пространство + **Глобальный режим задач** в реальном времени |
| **Сфера задач** | Только чат-обёртка для кода | Единый цикл: **код, ops, Office Cloud Docs (DOCX/XLSX/PPTX), cron и автоматизация рабочего стола** |
| **Саб-агенты и память** | Одноразовые чёрные ящики с амнезией | Главное окно создаёт/переиспользует **дочерние окна с общей памятью** + 4 уровня идентичности |
| **Квоты и отказ** | Один аккаунт выгорает, остальные простаивают | **Автобалансировка 7-дневных квот** между серверами и пользователями ОС |
| **Качество и аудит** | ИИ сам себя проверяет и пропускает баги | Кросс-вендорный цикл **`Executor × Auditor`** P0 (Antigravity/Claude + Codex) до зелёного |
| **Вдали от стола** | Привязка к ПК или возня с VPN | **Смартфон сначала**: (1) Чаты и задачи → (2) Постановка и одобрение → (3) **4K рабочий стол (`AIDesk`)** + **Remote Computer Use (RCU)** + Apple Watch |

## Скриншоты

### Десктоп

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-sidebar.png"><img src="../landing/imcodes-sidebar.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes0.png"><img src="../landing/imcodes0.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes1.png"><img src="../landing/imcodes1.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes2.png"><img src="../landing/imcodes2.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-nodes.png"><img src="../landing/imcodes-nodes.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-clouddocs.png"><img src="../landing/imcodes-clouddocs.png" width="49%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes3.png"><img src="../landing/imcodes3.png" width="49%" /></a>
</p>

### iPad / Планшет

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad2.png"><img src="../landing/imcodes-ipad2.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-ipad3.png"><img src="../landing/imcodes-ipad3.png" width="48%" /></a>
</p>

### iPhone Duo / Складные устройства

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo1.png"><img src="../landing/imcodes-duo1.png" width="48%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-duo2.png"><img src="../landing/imcodes-duo2.png" width="48%" /></a>
</p>

### Мобильные устройства

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m0.png"><img src="../landing/imcodes-m0.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m1.png"><img src="../landing/imcodes-m1.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m2.png"><img src="../landing/imcodes-m2.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m3.png"><img src="../landing/imcodes-m3.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m4.png"><img src="../landing/imcodes-m4.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m5.png"><img src="../landing/imcodes-m5.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m6.png"><img src="../landing/imcodes-m6.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m7.png"><img src="../landing/imcodes-m7.png" width="32%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-m8.png"><img src="../landing/imcodes-m8.png" width="32%" /></a>
</p>

### Apple Watch

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch1.png"><img src="../landing/imcodes-watch1.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch0.png"><img src="../landing/imcodes-watch0.png" width="31%" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/imcodes-watch2.png"><img src="../landing/imcodes-watch2.png" width="31%" /></a>
</p>

Прямо с запястья доступны статус сессий, счётчик непрочитанных, пуши и быстрые голосовые ответы.

## Скачать

<a href="https://apps.apple.com/us/app/im-codes/id6761014424"><img src="https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg" height="40" alt="Download on the App Store" /></a>

- **iOS, iPadOS и Apple Watch:** [App Store](https://apps.apple.com/us/app/im-codes/id6761014424)
- **Веб-приложение:** [app.im.codes](https://app.im.codes)
- **Android (актуальная · R2 CDN):** [APK (Google Play)](https://im.codes/api/downloads/latest/android-with-fcm) · [APK (без Google)](https://im.codes/api/downloads/latest/android-without-fcm)
- **Установщики для ПК (актуальная · R2 CDN):** [macOS Apple Silicon (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac) · [macOS Intel (`.pkg`)](https://im.codes/api/downloads/latest/desktop-mac-intel) · [Windows (`.exe`)](https://im.codes/api/downloads/latest/desktop-win) · [Linux (`.deb`)](https://im.codes/api/downloads/latest/desktop-linux-deb) · [Linux (`.sh`)](https://im.codes/api/downloads/latest/desktop-linux-sh)
- **Предыдущие релизы:** [GitHub Releases](https://github.com/im4codes/imcodes/releases)

## Установка

```bash
curl -fsSL https://im.codes/install.sh | bash
# fallback: npm install -g imcodes
```

## Быстрый старт

> Вы можете сразу использовать `app.im.codes` или в любой момент развернуть IM.codes на собственном сервере.

1. **Настольные ПК (macOS / Windows / Linux):** скачайте **Desktop App** и войдите — машина привязывается автоматически без CLI-команд.
2. **Headless-серверы Linux:** установите CLI и выполните:

```bash
imcodes bind https://app.im.codes/bind/<api-key>
```

Привязывает машину, запускает демон системным сервисом и добавляет её в веб-/мобильный интерфейс. Подробнее в [руководстве пользователя](https://im.codes/guide/ru.html).

## Self-Host

### Установка одной командой

Требуются Docker и домен с DNS, указывающим на сервер:

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
mkdir imcodes && cd imcodes
imcodes setup --domain imc.example.com
```

Создаёт конфиг, поднимает PostgreSQL + сервер + Caddy (авто-HTTPS), учётную запись `admin` и привязывает локальный демон. Для дополнительных машин:

```bash
curl -fsSL https://im.codes/install.sh | bash   # fallback: npm install -g imcodes
imcodes bind https://imc.example.com/bind/<api-key>
```

### Ручная установка

```bash
git clone https://github.com/im4codes/imcodes.git && cd imcodes
./gen-env.sh imc.example.com        # создаёт .env со случайными секретами и печатает пароль admin
docker compose up -d
```

Сгенерированный `docker-compose.yml` уже использует `pgvector/pgvector:pg18`. Войдите на `https://your-domain` под `admin` и привяжите машины через `imcodes bind`.

## Windows

Windows поддерживается нативно без WSL. Прямое подключение по нативным протоколам SDK и ACP к 18+ ИИ-движкам работает из коробки.

### Установка и привязка (Windows)

```powershell
irm https://im.codes/install.ps1 | iex
# fallback: npm install -g imcodes
imcodes bind https://app.im.codes/bind/<api-key>
```

### Обновление (Windows)

```cmd
imcodes upgrade
```

Также поддерживается удалённое обновление из веб-интерфейса.

### Устранение неполадок (Windows)

Если демон остановился после автообновления:

```cmd
imcodes repair-watchdog
```

Если `imcodes` не найден в `PATH`:

```cmd
npm prefix -g
setx PATH "<npm-prefix-path>;%PATH%"
```

Откройте **новое** окно терминала. Лог ошибок watchdog: `%USERPROFILE%\.imcodes\watchdog.log`.

## Архитектура и автоматизация

```
Вы (браузер / десктоп / мобильный / Apple Watch)
        ↓ WebSocket
Server (self-hosted + pgvector + Cloud Docs)
        ↓ WebSocket
Daemon (рабочие машины)  |  imcodes-edge (Управляемые узлы за NAT / опц. AIKVMbox)
        ↓ нативные протоколы SDK / ACP / управляемый MCP
ИИ-агенты (Claude Code / Codex / Antigravity CLI / Qwen / Cursor / Copilot / OpenCode и др.)
        ↔ imcodes send / collab_send (межагентная и межсерверная связь)
```

- **Демон и Edge:** Лёгкий Node.js демон подключается напрямую по **нативным протоколам SDK и ACP** к 18+ ведущим ИИ-движкам (Claude Code SDK, Codex SDK, Antigravity CLI `agy-sdk`, Qwen, Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code и CodeBuddy) — прямо из коробки. Машины за NAT работают через `imcodes-edge`. Всё остаётся на вашей инфраструктуре.
- **Управляемый MCP:** stdio MCP, привязанный в рантайме к сессии, проекту, пользователю и серверу (агенты не могут подделать идентификатор). Покрывает **Memory** (`search_memory`, `list_memory_summaries`, `get_memory_sources`, `save_observation`, `save_preference`), **Task Pairs & Pool** (`pair_create`, `pair_dispatch`, `pair_verdict`, `pair_close`, `pair_task_update`, `pair_resource_claim`, `execution_pool_get` / `execution_pool_set`), **узлы & Computer Use** (`list_machines`, `exec_remote`, `send_file_to_machine`, `fetch_file_from_machine`, `computer_use_docs`, `computer_use_call`), **Cloud Docs** (`cloud_docs`), **сообщения** (`send_list_targets`, `send_im_message` / `collab_send`), **Cron** (`cron_create`, `cron_list`, `cron_update`, `cron_delete`, `cron_*_self`), **псевдонимы/пины** (`resolve_alias`, `save_alias`, пины, голосовые ключевые слова), **Capabilities** (`capability_*`) и **P2P / проброс портов** (`p2p_*`, `port_forward_*`, `local_preview_bookmarks_manage`, `mini_apps_manage`, `org_units_manage`, `advisory_council_manage`, `memory_manage`, `mobile_action_trigger`, `mobile_calendar_manage`, `mobile_alarm_manage`).
- **Локальная автоматизация через `imcodes send` и Script-сессии:** `imcodes send` отправляет сообщения в любое окно на **локальной машине** (между серверами используйте `collab_send`), с предохранителями глубины, частоты и рассылки для подключения логов, вебхуков, ops-скриптов, ботов и CI. Шорткаты: `@` файлы, `@@` Team (`@@all(config)` / `@@all+`), `;` псевдонимы, `^` узлы и `&` Cloud Docs.

```bash
# Внутренние управляемые сессии (--reply требует IMCODES_SESSION)
imcodes send "Plan" "review the changes in src/api.ts"
imcodes send "Cx" "run tests" --reply
imcodes send --all "migration complete, check your end"

# Внешние системы (GitHub PR/Issue, CI-алерты, боты) с асинхронным вебхуком
imcodes send "Claude" "CI failed on main — check /tmp/ci.log and fix" \
  --callback https://hooks.example.com/imcodes-result \
  --callback-meta '{"pr":42,"repo":"app"}' \
  --callback-doc @/etc/imcodes/ci-callback-api.md
```

> **Совет:** `--reply` предназначен только для внутренних управляемых сессий. Для внешних коллбэков используйте `--callback <url>`, `--callback-meta <json>` и `--callback-doc <текст или @файл>`. Частые контракты API храните в файле идентичности сессии для кэширования промптов.

```python
# monitor.py — следит за логом в script-сессии и будит агента при ошибках
import subprocess, time

while True:
    with open("/var/log/app.log") as f:
        for line in f:
            if "ERROR" in line:
                subprocess.run([
                    "imcodes", "send", "Claude",
                    f"Fix this error and write the patch to /tmp/fix.patch:\n{line}"
                ])
    time.sleep(30)
```

### Интернационализация

7 языков: English, 简体中文, 繁體中文, Español, Русский, 日本語 и 한국어. Переключатель в нижней части боковой панели.

### Чем IM.codes НЕ является

- Не ещё одна ИИ-IDE
- Не просто чат-обёртка
- Не просто удалённый терминальный клиент
- Не замена Claude Code, Codex, Antigravity CLI или Qwen
- Это слой сообщений, памяти, ревью и управления поверх них

## Опциональное аппаратное расширение: AIKVM (~$15 AIKVMbox)

Если компьютер выключен, завис или требует переустановки ОС из BIOS, **AIKVMbox** (~$15 на базе б/у OneCloud Amlogic S805 + карты захвата MS2109 HDMI) подключается как **опциональное расширение** к `imcodes-edge` для IP-KVM уровня BIOS→ОС (**Powered by IM.codes**). Сайты: [AIKVM.net](https://aikvm.net) · [AIDesk.to](https://aidesk.to) · Репозитории: [im4codes/aikvm](https://github.com/im4codes/aikvm) · [im4codes/aidesk](https://github.com/im4codes/aidesk) · [im4codes/remote-computer-use](https://github.com/im4codes/remote-computer-use).

- **WebRTC P2P/TURN и захват до 60Hz:** `remote.desktop.session.v3` / `capture.kvm.v1` / `encoder.h264.v1` / `input.v1`, без HTTP/WS-реле видео/ввода, с автопереключением и восстановлением MJPEG. Карта захвата до **60Hz** (`1080p`/`720p`): P2P без искусственного лимита FPS, TURN ограничен `relayBitrateCapBps`.
- **USB OTG HID, Virtual Media (MSD) и ATX:** USB OTG HID / CH9329, загрузка/монтирование ISO по URL, управление питанием ATX через `/dev/gpiochipN` (совместимо с SQLite One-KVM) и **7-уровневое автоименование по серийному номеру**.
- **ИИ-мост без драйверов и раскладка ОС:** `crates/imcodes-aikvm-bridge/` по CDC-ACM для дерева UI и `OP_TYPE_TEXT` (откат на USB HID), автоопределение ОС и память раскладки `macOS ↔ Windows/macOS/Linux` на машину. На поддерживаемых Windows-целях с USB-serial мостом вставка одиночного фрагмента автоматически использует буфер обмена и `Ctrl+V` (многофрагментный ввод и старые запросы без поля его пропускают); иначе используется ввод по serial или **чистый HID Unicode/китайский ввод**.
- **Эксплуатация:** Пропуск мастера первичного пароля прямо в root shell, фиксированная строка статуса в 1 линию, совместимость с One-KVM v2, PiKVM `kvmd`, NanoKVM и JetKVM, плюс `scripts/aikvm-lan-provision.mjs`.

### Кратко (`AIKVMbox`)

| Параметр | Особенность |
|---|---|
| **Разрешение и FPS** | **`1080p · Up to 60 FPS`** — без лимита FPS в прямом WebRTC P2P; реле адаптивно по полосе |
| **Видеопоток** | **`Hardware H.264`** — низкая задержка с авто-фоллбэком и восстановлением MJPEG |
| **Эталонное железо** | **`~$15 AIKVMbox`** — контроль BIOS, виртуальный ISO, питание ATX и USB HID |
| **Размер бинарника** | **`7.5 MB`** — один статический файл, ноль зависимостей |

*Примечание: карта захвата нативно поддерживает до **60Hz** (`1080p`/`720p`); фактический FPS зависит от железа (ARMv7 / ARM64 / x86).*

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-control-h264.png"><img src="../landing/aikvm-control-h264.png" width="49%" alt="Окно управления AIKVMbox 1920x1080 H.264 V4L2 M2M" /></a>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-virtual-media.png"><img src="../landing/aikvm-virtual-media.png" width="49%" alt="Интерфейс монтирования ISO Virtual Media MSD" /></a>
</p>

<p>
<a href="https://raw.githubusercontent.com/im4codes/imcodes/master/landing/aikvm-topology.svg"><img src="../landing/aikvm-topology.svg" width="100%" alt="Схема топологии AIKVM" /></a>
</p>

### Спецификация железа BOM (~$15, цены на вторичном рынке)

| Компонент | Характеристики / роль | Оценка цены |
|---|---|---|
| OneCloud (玩客云) | Amlogic S805 · 1GB RAM · 8GB eMMC · GbE | ~$4–8 (¥20–50) |
| MS2109 HDMI→USB | Карта захвата HDMI 1080p | ~$5–6 (¥30–40) |
| Кабели и ATX (опц.) | USB-A OTG, HDMI, Ethernet, опц. GPIO ATX | ~$3–5 |

### Open-source KVM проекты и соблюдение лицензий

| Проект | Stars | Лицензия | Роль |
|---|---:|---|---|
| [mofeng-git/One-KVM](https://github.com/mofeng-git/One-KVM) | 2,676 | AGPL-3.0 | Эталон IP-KVM для OneCloud (`docs.one-kvm.cn`) |
| [pikvm/pikvm](https://github.com/pikvm/pikvm) | 10,652 | GPL-3.0 | Экосистема IP-KVM на Raspberry Pi (`kvmd`, `pikvm.org`) |
| [sipeed/NanoKVM](https://github.com/sipeed/NanoKVM) | 6,667 | GPL-3.0 | Бюджетный RISC-V SG2002 IP-KVM (`wiki.sipeed.com/nanokvm`) |
| [jetkvm/kvm](https://github.com/jetkvm/kvm) | 5,596 | GPL-2.0 | Go + WebRTC H.264 IP-KVM (`jetkvm.com`) |

> **Соблюдение лицензий:** IM.codes распространяется под **BSL 1.1**. Проекты выше упомянуты исключительно для признания вклада экосистемы, сравнения и совместимости протоколов — **исходный код GPL/AGPL в IM.codes не копировался**.

## Требования

- macOS, Linux или Windows (без WSL: `irm https://im.codes/install.ps1 | iex`, запасной вариант `npm install -g imcodes`)
- Node.js >= 22
- **Прямое подключение по нативным протоколам SDK и ACP** к 18+ ИИ-движкам — работает из коробки.
- Минимум один ИИ-агент: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), Antigravity CLI, [Qwen](https://github.com/QwenLM/qwen-agent), Qoder, GitHub Copilot, Cursor, OpenCode, Grok, Kimi, DeepSeek, Hermes, Pi, Muse Code или CodeBuddy

## О проекте

Это личный проект, на 100% созданный и развиваемый в самом IM.codes. Всё начиналось с [Claude Code](https://github.com/anthropics/claude-code); сейчас проект полностью разрабатывается и выпускается с помощью Antigravity и [Codex](https://github.com/openai/codex). Прощай, Claude — увидимся никогда.

## Отказ от ответственности

IM.codes — независимый проект с доступным исходным кодом (source-available), не аффилированный, не одобренный и не спонсируемый Anthropic, OpenAI, Google, Alibaba или любыми другими упомянутыми компаниями. Все товарные знаки принадлежат их владельцам.

## Лицензия

[Business Source License 1.1 (BSL 1.1)](../LICENSE) — [Коммерческое лицензирование](../COMMERCIAL-LICENSE.md) | [Уведомления о сторонних компонентах](../THIRD_PARTY_NOTICES.md)

- **Непродакшен и личное продакшен-использование:** Оценка, тестирование, разработка, копирование, модификация и корректное распространение с сохранением уведомлений и правил товарных знаков бесплатны для организаций любого размера. Личное продакшен-использование физлицами на собственных устройствах/серверах (без централизованного корпоративного развёртывания, командного доступа и коммерческого хостинга/SaaS/white-label для третьих лиц) бесплатно навсегда независимо от размера работодателя.
- **Внутреннее продакшен-использование малыми командами:** Покрывается бесплатно по Additional Use Grant только при **одновременном** соблюдении лимитов: **<= 5** активных пользователей/мест **и** **<= 50** сотрудников в организации суммарно по юрлицу, всем аффилированным лицам и инстансам.
- **Вне Additional Use Grant (нужна коммерческая лицензия):** До даты перехода превышение любого порога (`6/50` или `5/51`) либо продакшен-использование для хостинга/мультитенантного SaaS/коммерческой white-label перепродажи (даже одним человеком) требует коммерческой лицензии через `support@im.codes`.
- **Дата перехода:** Переходит под [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) через 4 года после публикации каждой версии (`2030-11-26` для данного релиза).
- **Предыдущие релизы:** Версии IM.codes, опубликованные до перехода на Business Source License 1.1, остаются под лицензией MIT для соответствующих прошлых коммитов.

© 2026 [IM.codes](https://im.codes)
