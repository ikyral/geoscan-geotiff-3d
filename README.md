# Отображение GeoTIFF в CesiumJS

![Трёхмерная визуализация геопространственных данных](images/geo-overview.png)

## Коротко о кейсе

Разработайте приложение для трёхмерной визуализации геопространственных данных. Определите основную проблему и предложите решение на указанном стеке. Цель кейса — познакомиться с геоинформационными системами и тем, как в них используются карты, слои и данные со спутников и беспилотников. Дополнительная цель — корректно отобразить предоставленные данные в своём приложении.

## Задание

Создайте приложение, которое визуализирует в браузере разные GeoTIFF-файлы с помощью CesiumJS. В качестве входных данных используйте предоставленный набор GeoTIFF.

![Визуализация GeoTIFF в браузере с помощью CesiumJS](images/geotiff-cesium.png)

## Входные данные

[Скачать материалы GeoTIFF на Яндекс Диске](https://disk.360.yandex.ru/d/Zhyc4ejuktGGog). В папке `tiff` есть два раздела — `elevation` и `image`.

## Критерии успешного выполнения

1. Определение основной **проблемы** задачи и предложенное решение.
2. **Скорость обработки** входных данных и их непосредственный рендеринг.
3. Поддержка приложением **разных типов** GeoTIFF и способа их **классификации** - от простого к сложному.

## Результат работы

1. Доклад о проделанном ресерче и защита выбранных технологий.
2. Демонстрация работы приложения.

---

## Архитектура и быстрый запуск

Решение построено на гибридной архитектуре **Zero-Copy / Cloud Optimized GeoTIFF (COG) + динамический XYZ/Terrain-тайлер (`FastAPI` + `rasterio`/`rio-tiler`/`rio-cogeo`) + `CesiumJS`** без необходимости платного токена Cesium Ion. Поддерживаются как 2D-растровые слои (`WebMercatorQuad` PNG), так и настоящий 3D-рельеф по ЦМР (`GeographicTilingScheme` Float32 heightmaps с управлением масштабом высот и наклоном камеры).

Подробное обоснование технологий, таксономия классификации GeoTIFF и схемы потоков данных описаны в [docs/architecture.md](docs/architecture.md), а замороженный API-контракт — в [contracts/openapi.json](contracts/openapi.json).

### Запуск одной командой (Docker Compose)

1. Положите GeoTIFF-файлы в `data/tiff/` (папка монтируется в контейнер только для чтения `:ro`; другую папку задаёт переменная `GEOTIFF_DIR`).
2. Запустите сборку и контейнеры:
   ```bash
   docker compose up --build
   ```
3. Откройте приложение в браузере:
   - **Веб-интерфейс (3D-ГИС):** http://localhost:8080
   - **API и Swagger-документация:** http://localhost:8000/docs

### Независимая локальная разработка

#### Backend (`backend/`)
Требуется Python 3.12 и [uv](https://docs.astral.sh/uv/):
```bash
cd backend
uv sync
INPUT_DIR=../data/tiff STORAGE_DIR=../data/storage uv run uvicorn app.main:app --reload --port 8000
```
Проверки качества и тесты:
```bash
uv run ruff check .
uv run ruff format --check .
uv run mypy app
uv run pytest -v
```

#### Frontend (`frontend/`)
Требуется Node.js 22+:
```bash
cd frontend
npm install
# Для автономной работы на моках из contracts/examples без запущенного бэкенда:
VITE_API_MOCK=true npm run dev
# Для работы с локальным бэкендом на :8000:
npm run dev
```
Тема интерфейса (светлая или тёмная) берётся из системных настроек, выбор в шапке запоминается. Цвета и контраст описаны в [docs/design-tokens.md](docs/design-tokens.md).

Проверки качества и сборка:
```bash
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
```

### Структура репозитория

- `contracts/` — замороженная OpenAPI-схема и эталонные JSON-примеры
- `backend/` — FastAPI-сервис инспекции, классификации, COG-подготовки и тайлинга
- `frontend/` — React + TypeScript + Vite + CesiumJS клиент
- `docs/architecture.md` — документация архитектуры и таксономии
- `AGENTS.md` — правила параллельной работы команды и команды валидации
- `data/tiff/` — набор GeoTIFF жюри, сканируется при старте (игнорируется Git)
