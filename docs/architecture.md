# Архитектура системы GeoScan 3D GIS

## 1. Основная инженерная проблема и обоснование решения (для защиты)

Наивная загрузка сырых GeoTIFF в браузер (`geotiff.js` / `SingleTileImageryProvider`) не работает на реальных геоданных по пяти причинам:
1. **Переполнение RAM браузера:** ортофотопланы и ЦМР БВС занимают сотни мегабайт – гигабайты (тестовый набор — ~2.0 ГБ, до 380 Мп на один файл).
2. **Аппаратный лимит WebGL `MAX_TEXTURE_SIZE`:** многие видеокарты ограничены текстурами `16384×16384`, тогда как `Thermal_Gray.tif` имеет `18996×19999` px, а `MagadanNatalka_DEM-1-8.tif` — `16547×82` px.
3. **Сложные и нестандартные CRS:** данные поступают в UTM (`EPSG:32612`), региональных проекциях со сдвигом датума (`EPSG:31276 MGI Balkans` с 7-параметрическим `TOWGS84`), и в локальных МСК без EPSG-кода (`msk_Natalkinskaya`, эллипсоид Красовского 1942, `ProjectedCSType=32767`).
4. **Разнородные форматы пикселей и NoData:** `uint8` RGBA, `uint16` CIR и LWIR тепловизор, `float32` высоты с `NoData=-32767`, 6-канальные мультиспектральные кубы (`MicaSense RedEdge`), 4-канальные `Parrot Sequoia` с `ExtraSamples=(0,0,0)`.
5. **Отсутствие внутреннего тайлинга и пирамид (overviews):** часть файлов записана полосами (`RowsPerStrip=1..8`) без пирамид, из-за чего чтение обзорного фрагмента требует сканирования всего файла.

### Почему выбран гибрид «Zero-Copy / COG + Динамический XYZ-тайлер + CesiumJS»
- **Вместо статической нарезки (`gdal2tiles`):** не генерирует сотни тысяч мелких PNG и не «запекает» визуализацию — пользователь может на лету менять `colormap`, диапазон `min/max`, `hillshade`, комбинации каналов и индексы `NDVI`/`NDRE`.
- **Zero-Copy + фоновая конвертация COG:** 7 из 10 реальных файлов уже тайлированы (`256×256`) и имеют пирамиды — бэкенд проверяет это за миллисекунды и публикует их без копирования и дублирования на диске. Оставшиеся «сырые» файлы (`stripped` / без пирамид) и пользовательские загрузки автоматически конвертируются в фоне в Cloud Optimized GeoTIFF (`rio-cogeo`, `DEFLATE` + `PREDICTOR=2/3`, внутренние overviews) с кешированием результата.
- **Динамический тайлер (`rio-tiler` + NumPy + LRU-кеш):** читает с диска только нужные блоки `256×256` нужного уровня пирамиды (`O(1)` по памяти), на лету репроецирует в `WebMercatorQuad` (`EPSG:3857`) с учётом `WKT`/`TOWGS84`, считает `expression`, рескейлинг и метрический `hillshade`, возвращая готовый PNG/WebP тайл за единицы/десятки миллисекунд.
- **CesiumJS без платного токена Ion:** отображение на 3D-глобусе поверх свободных базовых карт (OpenStreetMap, приглушённый OpenStreetMap для тёмной темы, OpenTopoMap, Спутник Esri; для OSM `maximumLevel: 19`), при этом для слоёв БВС с GSD 2–6 см выставляется динамический `max_zoom` до `24` и строгий `Rectangle` для исключения лишних запросов за пределами растра.
- **Настоящий 3D-рельеф (`DemTerrainProvider`):** любой готовый слой высот (`dem_elevation` или `single_band_continuous` с `sub_kind="elevation"`) можно подключить в качестве источника геометрии рельефа глобуса в реальном масштабе высот; поворот и наклон камеры даёт компас в углу карты. Бэкенд отдает vertex-aligned `size × size` (по умолчанию `65×65`) `float32` heightmap-тайлы в сетке `GeographicTilingScheme` (`WorldCRS84Quad`), где соседние тайлы имеют идентичные высоты на общих границах, а ортофото и тематические слои драпируются поверх рельефа.

---

## 2. Таксономия автоматической классификации GeoTIFF (от простого к сложному)

Классификатор опирается на метаданные заголовка (`ColorInterp` / `ExtraSamples`, `dtype`, `ColorMap`, `CRS`, `VerticalUnits`) и быструю статистику по overview-окну (`<= 512×512`) с маскированием `nodata` и `alpha_band`:

| Уровень | `raster_kind` | `sub_kind` | Правило определения | Реальный пример из `tiff/` | Дефолтный рендеринг |
|---|---|---|---|---|---|
| **Простой (`simple`)** | `rgb_ortho` | `null` | `len(data_bands) == 3` и `dtype == uint8` (включая 4-кан. RGBA) | `3bands.tif`, `P122_1805_Banjaluka_ortho-2-14.tif` | Прямой RGB + Alpha (`bilinear`) |
| **Средний (`medium`)** | `dem_elevation` | `elevation` | `len(data_bands) == 1` и (`float32`/`float64`/`int16` с признаками высот, `VerticalUnits`, `nodata=-32767` или имя `DEM/DTM/DSM/elev`) | `111.tif`, `Luchanovo_p3_DEM_elev.tif`, `mong_50cm_DEM-1-0.tif`, `MagadanNatalka_DEM-1-8.tif` | `colormap=terrain`, `rescale=p2,p98`, **метрический `hillshade=true`** |
| **Средний (`medium`)** | `single_band_continuous` | `thermal` \| `index` \| `generic` | `len(data_bands) == 1` и непрерывные значения (в т.ч. 2-кан. `Data + Alpha`, где 2-й канал `ColorInterp.alpha`); при float в `[-1.05..1.05]` -> `index` | `Thermal_Gray.tif` (2×`uint16`: LWIR + Alpha) | `thermal` -> `inferno`; `index` -> `rdylgn`; `rescale=p2,p98` |
| **Сложный (`complex`)** | `categorical` | `null` | Наличие палитры `ColorInterp.palette` (`ColorMap`) ИЛИ 1 целочисленный канал с `2..32` уникальными значениями | Классифицированные карты землепользования | `resampling=nearest`, палитра из TIFF или CVD-safe цвета + легенда |
| **Сложный (`complex`)** | `multispectral` | `null` | `len(data_bands) > 3` ИЛИ (`len(data_bands) == 3` и `dtype != uint8`, напр. 16-бит CIR) | `15 квартал 10 выдел ОРТО CIR.tif` (`uint16`), `Micasence_REDEDGE.tif` (5+Alpha), `Sequoia_Sample_GEOTIFF_01.tif` (4×`uint16`, `ExtraSamples=0`) | RGB/CIR композит с `p2,p98` по каналам + пресеты `NDVI`/`NDRE` |

### Критические краевые случаи из реального набора данных
1. **`ExtraSamples=2` vs `ExtraSamples=0`:** `Thermal_Gray.tif` (2 канала) и `Micasence_REDEDGE.tif` (6 каналов) имеют `ColorInterp.alpha` на последнем канале, а 4-канальный `Sequoia_Sample_GEOTIFF_01.tif` имеет `ExtraSamples=(0,0,0)` (`ColorInterp.undefined`) — это 4 спектральных канала (G, R, RedEdge, NIR), а не RGBA!
2. **Метрический `hillshade` для географических DEM (`EPSG:4326`):** нельзя вычислять градиенты высот по градусным пикселям напрямую. Тайлер читает буферизованный тайл в `EPSG:3857` (метры с поправкой на `cos(lat)`), считает отмывку методом Хорна и смешивает с `colormap` за один проход.

---

## 3. Контракт API и потоки данных

Зафиксирован в [contracts/openapi.json](../contracts/openapi.json).

### Поток 1: Автосканирование на старте (`INPUT_DIR`)
`Startup / POST /api/layers/rescan` → рекурсивный обход `.tif`/`.tiff` → проверка `(relative_path, size, mtime_ns)` в SQLite WAL → при совпадении мгновенное восстановление записи; для новых файлов — инспекция заголовка + overview-статистика → если `is_tiled && has_overviews` → статус `ready` (Zero-Copy), иначе `converting` и постановка в фоновый воркер `rio-cogeo`.

### Поток 2: Потоковая загрузка через браузер
`Drag-and-drop` → `POST /api/layers/upload` (`Nginx proxy_request_buffering off`, лимит `10G`) → проверка расширения `.tif`/`.tiff`, magic-байт TIFF/BigTIFF в первом 1 МБ чанке и лимита `MAX_UPLOAD_SIZE_MB` на лету → запись в `/data/storage/uploads/{uuid}.tif` → инспекция + `202 Accepted` → (при необходимости) фоновая конвертация в `/data/storage/cogs/{layer_id}.tif` → фронтенд опрашивает `GET /api/layers/{layer_id}` до `status === "ready"`.

### Поток 3: Динамический рендеринг и 3D-рельеф в CesiumJS
- **Растровые слои (PNG/WebP):** `UrlTemplateImageryProvider` запрашивает `/tiles/{layer_id}/{z}/{x}/{y}.png?bidx=...&expression=...&rescale=...&colormap=...&hillshade=...&resampling=...` → бэкенд берет путь из реестра (без пользовательских путей/URL!), проверяет пересечение с `bounds_wgs84` (иначе быстро возвращает кешированный пустой тайл), читает тайл из пирамиды с учётом overviews, применяет формулу/рескейлинг/палитру/hillshade, кеширует в LRU и отдаёт PNG или WebP.
- **3D-геометрия рельефа (Float32 Heightmap):** `DemTerrainProvider` (на базе `GeographicTilingScheme` + `TileAvailability`) запрашивает `/tiles/{layer_id}/terrain/{z}/{x}/{y}.f32?size=65&resampling=bilinear&fill=0` только в границах растра → бэкенд перепроецирует высоты в vertex-aligned сетку `float32` с маскированием `nodata`/`alpha`, кеширует в LRU и отдаёт бинарный поток `application/octet-stream` (сжимаемый `gzip` в Nginx).

### Оформление интерфейса
Все цвета интерфейса заданы токенами в `frontend/src/styles/tokens.css`, две темы переключаются атрибутом `data-theme` на `<html>`. Тема по умолчанию следует `prefers-color-scheme`, сохранённый выбор главнее. Базовая карта по умолчанию зависит от темы (OpenStreetMap и его приглушённый вариант). Токены, контраст и логотип описаны в [design-tokens.md](design-tokens.md).

---

## 4. Меры безопасности
- **Нет SSRF / LFI:** тайлер принимает только ID слоя из SQLite, никаких `?url=...`.
- **Защита от Path Traversal:** имя файла на диске всегда `{uuid}.tif` с проверкой `is_relative_to(uploads_dir)`; оригинальное имя хранится только как строка метаданных.
- **Защита от OOM и Zip/Tiff-бомб:** потоковая запись чанками, ограничение `MAX_UPLOAD_SIZE_MB` (10 ГБ по умолчанию) и `MAX_RASTER_PIXELS` (`2.5e9` пикселей).
- **Безопасный парсер `expression`:** разрешены только `b1..bN`, числа, скобки и `+ - * /` длиной до 128 символов.
