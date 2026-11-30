import type { LayerSummary } from "../types/api";

export interface TourStep {
  /** File name in the catalog (the jury dataset). */
  file: string;
  title: string;
  caption: string;
  /** Quick preset to apply (`true_color`, `cir`, `ndvi`, `ndre`). */
  preset?: string;
  /** Show the DEM as relief with this vertical exaggeration. */
  terrain?: number;
}

/** The demo script, simple to complex: what the jury should see and hear at each stop. */
export const TOUR_STEPS: TourStep[] = [
  {
    file: "P122_1805_Banjaluka_ortho-2-14.tif",
    title: "Простой случай: RGB-ортофото 436 МБ",
    caption:
      "8 бит, 3 канала и альфа как маска. Система координат MGI Balkans: 7 параметров сдвига " +
      "датума взяты из файла, без них снимок съехал бы на 84 м. Улицы совпадают с OSM.",
  },
  {
    file: "Thermal_Gray.tif",
    title: "Тепловизор: один канал 16 бит",
    caption:
      "Второй канал файла не данные, а 16-битная прозрачность. Значения растянуты по 2–98 % " +
      "и показаны палитрой с легендой.",
  },
  {
    file: "15 квартал 10 выдел ОРТО CIR.tif",
    title: "CIR 16 бит: 99 % холста пусто",
    caption:
      "Фон заполнен значением 65535. Статистику считаем только по пикселям с альфой > 0 и в " +
      "окне вокруг данных, поэтому снимок не белый и без рамок.",
    preset: "cir",
  },
  {
    file: "Micasence_REDEDGE.tif",
    title: "Мультиспектр MicaSense: NDVI",
    caption:
      "Каналы не подписаны. Какой из них NIR, классификатор определил по спектру растительности; " +
      "диапазон индекса тоже взят из данных.",
    preset: "ndvi",
  },
  {
    file: "mong_50cm_DEM-1-0.tif",
    title: "Модель рельефа в 3D",
    caption:
      "Высоты из того же GeoTIFF становятся поверхностью глобуса. Тайлы высот отдаёт наш " +
      "сервер, Cesium Ion не нужен. Ползунок усиливает рельеф.",
    terrain: 4,
  },
  {
    file: "P376_2207_MagadanNatalka_DEM-1-8.tif",
    title: "Самый сложный: местная система координат",
    caption:
      "CRS без кода EPSG и без сдвига датума. Собираем её из GeoKeys, подставляем Pulkovo 1942 " +
      "(сдвиг 127 м) и даём ввести свои параметры. В файле нет ни одного пикселя с данными: " +
      "показываем экстент.",
  },
];

export interface ResolvedStep {
  step: TourStep;
  layerId: string;
}

/** Match steps to catalog layers by file name; files that are not loaded are skipped. */
export function resolveTour(steps: TourStep[], layers: LayerSummary[]): ResolvedStep[] {
  return steps.flatMap((step) => {
    const layer = layers.find((item) => item.name === step.file && item.status === "ready");
    return layer ? [{ step, layerId: layer.id }] : [];
  });
}
