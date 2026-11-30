# AGENTS.md — Правила работы команды (50/50 Split)

Репозиторий разделён на строгие зоны ответственности для параллельной разработки без merge-конфликтов.

## Зоны ответственности

| Роль | Директория | Что разрешено менять |
|---|---|---|
| **Разработчик A (Neon Orchestrator)** | `backend/` | `backend/app/**`, `backend/tests/**`, `backend/pyproject.toml`, `backend/Dockerfile` |
| **Разработчик B (Opus)** | `frontend/` | `frontend/src/**`, `frontend/index.html`, `frontend/vite.config.ts`, `frontend/package.json` |
| **Замороженный контракт** | `contracts/` | `contracts/openapi.json`, `contracts/examples/*.json` — **НЕ менять в одностороннем порядке** |

## Протокол работы с `contracts/`

1. Источник истины для API и типов — `contracts/openapi.json` (продублирован в `backend/app/schemas.py` и `frontend/src/types/api.ts`).
2. Любое изменение поля, эндпоинта или query-параметра запрещено без согласованного обновления `contracts/openapi.json`, `backend/app/schemas.py` и `frontend/src/types/api.ts` в одном PR/задаче.
3. Разработчик B обязан поддерживать работоспособность `VITE_API_MOCK=true` через `frontend/src/api/mockData.ts`, синхронизированный с `contracts/examples/layers.json`.

## Команды проверки качества

### Backend (`backend/`)
```bash
cd backend
uv sync
uv run ruff check .
uv run ruff format --check .
uv run mypy app
uv run pytest -v
```

### Frontend (`frontend/`)
```bash
cd frontend
npm install
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
```

### Интеграционная сборка (`root`)
```bash
docker compose config -q
docker compose up --build
```

## Явные запреты

1. **Не трогать чужую директорию:** Разработчик A не редактирует `frontend/`, Разработчик B не редактирует `backend/`.
2. **Не добавлять тяжёлые внешние сервисы:** Никаких PostgreSQL/PostGIS, Redis, RabbitMQ, Celery, MinIO или Kubernetes — используется встроенный SQLite WAL и локальный volume.
3. **Не требовать токен Cesium Ion:** Приложение обязано запускаться и отображать глобус на свободных базовых слоях (OpenStreetMap / Carto Positron).
4. **Запрещено читать GeoTIFF целиком в RAM:**
   - Загрузка файлов на диск выполняется только потоково чанками (`CHUNK_SIZE_BYTES`).
   - Статистика и классификация вычисляются по overview / decimated-окнам (`<= 512x512`).
   - Исходные файлы в `tiff/` (`INPUT_DIR`) подключены **read-only** (`:ro`).
5. **Безопасность:**
   - Запрещены эндпоинты тайлера с произвольным `?url=...` или путями файловой системы (только `layer_id` из БД).
   - Имена загружаемых файлов на диске — только `{uuid}.tif` внутри `STORAGE_DIR/uploads` (оригинальное имя с кириллицей/пробелами хранится только как `display_name`).
   - Математические выражения (`expression`) валидируются строгим белым списком токенов до передачи в `numexpr`.
6. **Браузерная совместимость (Frontend):** Целевой уровень — **Baseline Widely Available**; новые CSS/DOM-фичи сопровождаются `@supports` fallback или прогрессивным улучшением; без полифиллов с внешними зависимостями.
7. **Git:** Не коммитьте содержимое `tiff/`, `task/`, `.agents/`, `.env`, `*.db*`, `.venv/`, `node_modules/`, `dist/`.
