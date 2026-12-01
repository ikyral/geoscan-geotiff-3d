import type {
  BandStats,
  ExpressionPreset,
  LayerDetail,
  RenderParams,
  SpectralPreset,
} from "../types/api";
import { formatRescale } from "./colormap";

export type BandRole = "blue" | "green" | "red" | "rededge" | "nir";

const MAX_EXPRESSION_LENGTH = 128;

// `(?<!\d)`: "1660 nm" (SWIR) must not read as 660 nm red.
const ROLE_PATTERNS: Array<[BandRole, RegExp]> = [
  ["rededge", /red\s*-?\s*edge|\bre\b|(?<!\d)7[0-4]\d\s*nm/i],
  ["nir", /\bnir\b|near[\s-]*infra|(?<!\d)(7[5-9]\d|8\d\d|9\d\d)\s*nm/i],
  ["red", /\bred\b|(?<!\d)6[4-9]\d\s*nm/i],
  ["green", /\bgreen\b|(?<!\d)5[2-7]\d\s*nm/i],
  ["blue", /\bblue\b|(?<!\d)4[4-9]\d\s*nm/i],
];

/** Guess spectral roles of bands from their descriptions and color interpretation. */
export function detectBandRoles(detail: LayerDetail): Partial<Record<BandRole, number>> {
  const roles: Partial<Record<BandRole, number>> = {};
  for (const stat of detail.bands_stats) {
    const text = `${stat.description ?? ""} ${stat.color_interp}`;
    const match = ROLE_PATTERNS.find(([role, pattern]) => !roles[role] && pattern.test(text));
    if (match) roles[match[0]] = stat.band_index;
  }
  return roles;
}

/**
 * `[p2, p98]` of a band, or `[min, max]` when most pixels share one value (a mask, a band with
 * a black border) and the percentiles coincide; `null` for a constant band. The tiler cannot
 * stretch a range of zero width, and the range editor would flag it as "от ≥ до".
 */
export function stretchRange(stat: BandStats): [number, number] | null {
  if (stat.p2 < stat.p98) return [stat.p2, stat.p98];
  if (stat.min < stat.max) return [stat.min, stat.max];
  return null;
}

/** Per-band `p2,p98` rescale string, or `null` when no usable statistics are known. */
export function percentileRescale(detail: LayerDetail, bands: number[]): string | null {
  const ranges: Array<[number, number]> = [];
  for (const band of bands) {
    const stat = detail.bands_stats.find((s) => s.band_index === band);
    const range = stat && stretchRange(stat);
    if (!range) return null;
    ranges.push(range);
  }
  return formatRescale(ranges);
}

export interface QuickPreset {
  id: string;
  name: string;
  params: Partial<RenderParams> | null;
  unavailableReason?: string;
}

function presetToParams(preset: SpectralPreset): Partial<RenderParams> {
  if (preset.mode === "expression") {
    return {
      bidx: null,
      expression: preset.expression,
      rescale: preset.rescale,
      colormap: preset.colormap,
    };
  }
  return { bidx: preset.bidx, expression: null, rescale: preset.rescale, colormap: null };
}

const QUICK_IDS = ["true_color", "cir", "ndvi", "ndre"] as const;

const FALLBACK_FORMULAS: Record<string, ExpressionPreset> = {
  ndvi: {
    id: "ndvi",
    name: "NDVI",
    formula_template: "(b{nir}-b{red})/(b{nir}+b{red})",
    default_colormap: "rdylgn",
    default_rescale: "-0.2,0.9",
  },
  ndre: {
    id: "ndre",
    name: "NDRE",
    formula_template: "(b{nir}-b{rededge})/(b{nir}+b{rededge})",
    default_colormap: "viridis",
    default_rescale: "-0.2,0.7",
  },
};

const QUICK_LABELS: Record<(typeof QUICK_IDS)[number], string> = {
  true_color: "Естественные цвета",
  cir: "Ближний ИК (CIR)",
  ndvi: "NDVI",
  ndre: "NDRE",
};

/**
 * One-click presets for multispectral layers: the layer's own `spectral_presets` win,
 * missing True Color / CIR / NDVI / NDRE are derived from detected band roles.
 */
export function buildQuickPresets(
  detail: LayerDetail,
  expressionPresets: ExpressionPreset[],
): QuickPreset[] {
  const roles = detectBandRoles(detail);
  const own = new Map(detail.spectral_presets.map((p) => [p.id, p]));

  const composite = (needed: BandRole[]): QuickPreset["params"] => {
    const bands = needed.map((role) => roles[role]);
    if (bands.some((b) => b === undefined)) return null;
    const bidx = bands as number[];
    return { bidx, expression: null, rescale: percentileRescale(detail, bidx), colormap: null };
  };

  const index = (id: "ndvi" | "ndre"): QuickPreset["params"] => {
    const template =
      expressionPresets.find((p) => p.id === id) ?? (FALLBACK_FORMULAS[id] as ExpressionPreset);
    let missing = false;
    const expression = template.formula_template.replace(/\{(\w+)\}/g, (_, role: string) => {
      const band = roles[role as BandRole];
      if (band === undefined) missing = true;
      return String(band ?? "");
    });
    if (missing) return null;
    return {
      bidx: null,
      expression,
      rescale: template.default_rescale,
      colormap: template.default_colormap,
    };
  };

  const derived: Record<(typeof QUICK_IDS)[number], () => QuickPreset["params"]> = {
    true_color: () => composite(["red", "green", "blue"]),
    cir: () => composite(["nir", "red", "green"]),
    ndvi: () => index("ndvi"),
    ndre: () => index("ndre"),
  };

  // A CIR file is stored as a photometric RGB image, so color_interp calls NIR "red": the derived
  // "true color" would repeat the layer's own CIR preset and both buttons would light up at once.
  const repeatsOwn = (params: Partial<RenderParams>) =>
    detail.spectral_presets.find((p) =>
      params.expression
        ? p.expression === params.expression
        : p.mode === "rgb" && JSON.stringify(p.bidx) === JSON.stringify(params.bidx),
    );

  const quick: QuickPreset[] = QUICK_IDS.map((id) => {
    const name = QUICK_LABELS[id];
    const preset = own.get(id);
    if (preset) return { id, name, params: presetToParams(preset) };
    const params = derived[id]();
    const twin = params && repeatsOwn(params);
    if (twin) {
      const twinName = QUICK_LABELS[twin.id as (typeof QUICK_IDS)[number]] ?? twin.name;
      return {
        id,
        name,
        params: null,
        unavailableReason: `Те же каналы, что у варианта «${twinName}»`,
      };
    }
    if (params) return { id, name, params };
    return {
      id,
      name,
      params: null,
      unavailableReason: "Не удалось определить нужные каналы по описаниям",
    };
  });

  const extra = detail.spectral_presets
    .filter((p) => !(QUICK_IDS as readonly string[]).includes(p.id))
    .map((p) => ({ id: p.id, name: p.name, params: presetToParams(p) }));

  return [...quick, ...extra];
}

/**
 * Mirror of the backend whitelist: only `b1..bN`, numbers, parentheses and `+ - * /`.
 * Returns an error message or `null` when the expression is valid.
 */
export function validateExpression(expression: string, bandCount: number): string | null {
  const trimmed = expression.trim();
  if (!trimmed) return "Введите формулу, например (b5-b3)/(b5+b3)";
  if (trimmed.length > MAX_EXPRESSION_LENGTH) {
    return `Формула длиннее ${MAX_EXPRESSION_LENGTH} символов`;
  }
  // Only space and tab: a no-break space pasted from a document fails in the backend parser.
  const tokens = trimmed.match(/b\d+|\d+(?:\.\d+)?|[()+\-*/]|[ \t]+|./g) ?? [];
  let bands = 0;
  let depth = 0;
  // Operands and binary operators must alternate; only a unary minus may precede an operand.
  let expectOperand = true;
  for (const token of tokens) {
    if (/^[ \t]+$/.test(token)) continue;
    if (/^b\d+$/.test(token) || /^\d+(?:\.\d+)?$/.test(token)) {
      if (!expectOperand) return `Пропущен оператор перед «${token}»`;
      // The backend takes `b[1-9][0-9]*`, and Python rejects integer literals like `01`.
      if (/^b0\d/.test(token)) return `Канал «${token}» пишется без нуля в начале`;
      if (/^0\d/.test(token)) return `Ноль в начале числа «${token}» не допускается`;
      if (token.startsWith("b")) {
        const band = Number(token.slice(1));
        if (band < 1 || band > bandCount) return `Канал ${token} вне диапазона b1..b${bandCount}`;
        bands += 1;
      }
      expectOperand = false;
    } else if (token === "(") {
      if (!expectOperand) return "Пропущен оператор перед «(»";
      depth += 1;
    } else if (token === ")") {
      if (expectOperand) return "Пустые скобки или оператор перед «)»";
      depth -= 1;
      if (depth < 0) return "Лишняя закрывающая скобка";
    } else if (/^[+\-*/]$/.test(token)) {
      if (expectOperand && token !== "-") return `Оператор «${token}» без левого операнда`;
      expectOperand = true;
    } else {
      return `Недопустимый символ «${token}»`;
    }
  }
  if (depth !== 0) return "Скобки не сбалансированы";
  if (expectOperand) return "Формула не может заканчиваться оператором";
  if (bands === 0) return "Формула должна использовать хотя бы один канал bN";
  return null;
}
