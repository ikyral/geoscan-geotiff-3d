FROM ghcr.io/astral-sh/uv:0.9-python3.12-bookworm-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    GDAL_CACHEMAX=256 \
    GDAL_NUM_THREADS=1 \
    VSI_CACHE=FALSE \
    GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR \
    GDAL_PAM_ENABLED=NO \
    CPL_LOG=/dev/null \
    PATH="/app/.venv/bin:$PATH"

RUN apt-get update \
    && apt-get install -y --no-install-recommends libexpat1 ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY app ./app

RUN useradd --create-home --shell /bin/bash appuser \
    && mkdir -p /data/input /data/storage/uploads /data/storage/cogs \
    && chown -R appuser:appuser /app /data/storage

USER appuser

EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--timeout-keep-alive", "65"]
