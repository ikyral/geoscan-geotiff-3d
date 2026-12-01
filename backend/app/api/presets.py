"""Colormap and spectral expression presets endpoint."""

from fastapi import APIRouter, Response

from app.schemas import ColormapPreset, ExpressionPreset, PresetsResponse

router = APIRouter(prefix="/api", tags=["presets"])

COLORMAPS: list[ColormapPreset] = [
    ColormapPreset(
        id="terrain",
        name="Terrain Relief",
        category="terrain",
        stops=["#333399", "#00A65A", "#E6E664", "#8B5A2B", "#FFFFFF"],
    ),
    ColormapPreset(
        id="viridis",
        name="Viridis",
        category="sequential",
        stops=["#440154", "#3B528B", "#21918C", "#5EC962", "#FDE725"],
    ),
    ColormapPreset(
        id="inferno",
        name="Inferno (Thermal)",
        category="sequential",
        stops=["#000004", "#57106E", "#BB3754", "#F98E09", "#FCFFA4"],
    ),
    ColormapPreset(
        id="magma",
        name="Magma",
        category="sequential",
        stops=["#000004", "#51127C", "#B73779", "#FB8861", "#FCFDBF"],
    ),
    ColormapPreset(
        id="plasma",
        name="Plasma",
        category="sequential",
        stops=["#0D0887", "#7E03A8", "#CC4778", "#F89540", "#F0F921"],
    ),
    ColormapPreset(
        id="cividis",
        name="Cividis (CVD-safe)",
        category="sequential",
        stops=["#00224E", "#414D6B", "#7C7B78", "#BCAF6F", "#FEE838"],
    ),
    ColormapPreset(
        id="rdylgn",
        name="RdYlGn (NDVI)",
        category="diverging",
        stops=["#A50026", "#F46D43", "#FFFFBF", "#66BD63", "#006837"],
    ),
    ColormapPreset(
        id="coolwarm",
        name="Coolwarm",
        category="diverging",
        stops=["#3B4CC0", "#8DB0FE", "#DDDDDD", "#F4987A", "#B40426"],
    ),
    ColormapPreset(
        id="gray",
        name="Grayscale",
        category="sequential",
        stops=["#000000", "#555555", "#AAAAAA", "#FFFFFF"],
    ),
]

EXPRESSIONS: list[ExpressionPreset] = [
    ExpressionPreset(
        id="ndvi",
        name="NDVI ((NIR - Red) / (NIR + Red))",
        formula_template="(b{nir}-b{red})/(b{nir}+b{red})",
        default_colormap="rdylgn",
        default_rescale="-0.2,0.9",
    ),
    ExpressionPreset(
        id="ndre",
        name="NDRE ((NIR - RedEdge) / (NIR + RedEdge))",
        formula_template="(b{nir}-b{rededge})/(b{nir}+b{rededge})",
        default_colormap="viridis",
        default_rescale="-0.2,0.7",
    ),
    ExpressionPreset(
        id="gndvi",
        name="GNDVI ((NIR - Green) / (NIR + Green))",
        formula_template="(b{nir}-b{green})/(b{nir}+b{green})",
        default_colormap="rdylgn",
        default_rescale="-0.2,0.9",
    ),
]


@router.get("/presets", response_model=PresetsResponse, operation_id="getPresets")
async def get_presets(response: Response) -> PresetsResponse:
    """Return available colormap palettes and spectral index formulas."""
    response.headers["Cache-Control"] = "public, max-age=86400"
    return PresetsResponse(colormaps=COLORMAPS, expressions=EXPRESSIONS)
