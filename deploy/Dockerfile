# Build from the repository root: docker build -f deploy/Dockerfile .
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS frontend
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY web/ ./
RUN npm run build

FROM ghcr.io/astral-sh/uv:0.13.5@sha256:32a7bb39b496babbd997b0a39a4d66c126bdaf5661b302bf6f06abda8deca6ff AS uv
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS base
FROM base AS dependencies
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --extra pg --no-dev --no-install-project --no-cache --no-python-downloads

FROM base AS runtime
ENV PATH="/app/.venv/bin:${PATH}" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    LUMINA_DB=/data/lumina.sqlite3
WORKDIR /app
RUN groupadd --gid 10001 lumina \
 && useradd --uid 10001 --gid lumina --no-create-home --shell /usr/sbin/nologin lumina \
 && install -d -o lumina -g lumina -m 0700 /data
COPY --from=dependencies /app/.venv /app/.venv
COPY --from=frontend /build/web/dist /app/web/dist
COPY lumina/ /app/lumina/
USER 10001:10001
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=4s --start-period=10s --retries=3 \
    CMD ["python", "-c", "import json,urllib.request as u; r=u.urlopen('http://127.0.0.1:8000/health',timeout=2); exit(0 if r.status == 200 and json.load(r).get('ok') is True else 1)"]
CMD ["uvicorn", "lumina.app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
