# Alfred's build of tb1337/paperless-mcp v0.1.1 (the source we reviewed).
# The project publishes no container image, so this installs the PyPI release on a base image
# pinned by digest. Every dependency is pinned with hashes in requirements.txt, so a rebuild gives
# the same code. To upgrade deliberately: read the new release, change requirements.in, rerun
# `uv pip compile requirements.in --generate-hashes --python-version 3.13 -o requirements.txt`,
# and update the KNOWN_SERVERS entry in apps/daemon/lib/suggested-risk.ts.
FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PAPERLESS_MCP_TRANSPORT=http \
    PAPERLESS_MCP_HOST=0.0.0.0 \
    PAPERLESS_MCP_PORT=8000

COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.txt \
    && rm /tmp/requirements.txt \
    && useradd --system --uid 1000 --create-home app

USER app
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["python", "-m", "paperless_mcp.healthcheck"]
ENTRYPOINT ["paperless-mcp"]
CMD ["--transport", "http"]
