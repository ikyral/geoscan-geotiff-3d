import type { ExpressionPreset, LayerDetail, RenderParams, SpectralPreset } from "../types/api";
import { formatRescale } from "./colormap";

export type BandRole = "blue" | "green" | "red" | "rededge" | "nir";

const MAX_EXPRESSION_LENGTH = 128;

const ROLE_PATTERNS: Array<[BandRole, RegExp]> = [
  ["rededge", /red\s*-?\s*edge|\bre\b|7[0-4]\d\s*nm/i],
  ["nir", /\bnir\b|near[\s-]*infra|(7[5-9]\d|8\d\d|9\d\d)\s*nm/i],
  ["red", /\bred\b|6[4-9]\d\s*nm/i],
  ["green", /\bgreen\b|5[2-7]\d\s*nm/i],
  ["blue", /\bblue\b|4[4-9]\d\s*nm/i],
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

/** Per-band `p2,p98` rescale string, or `null` when no statistics are known for those bands. */
export function percentileRescale(detail: LayerDetail, bands: number[]): string | null {
  const ranges: Array<[number, number]> = [];
  for (const band of bands) {
    const stat = detail.bands_stats.find((s) => s.band_index === band);
    if (!stat) return null;
    ranges.push([stat.p2, stat.p98]);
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

  const quick: QuickPreset[] = QUICK_IDS.map((id) => {
    const name = QUICK_LABELS[id];
    const preset = own.get(id);
    if (preset) return { id, name, params: presetToParams(preset) };
    const params = derived[id]();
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
  const tokens = trimmed.match(/b[1-9]\d*|\d+(?:\.\d+)?|[()+\-*/]|\s+|./g) ?? [];
  let bands = 0;
  let depth = 0;
  // Operands and binary operators must alternate; only a unary minus may precede an operand.
  let expectOperand = true;
  for (const token of tokens) {
    if (/^\s+$/.test(token)) continue;
    if (/^b[1-9]\d*$/.test(token) || /^\d+(?:\.\d+)?$/.test(token)) {
      if (!expectOperand) return `Пропущен оператор перед «${token}»`;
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
