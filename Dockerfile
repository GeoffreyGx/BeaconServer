FROM oven/bun:1.2.17-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY admin ./admin
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
# Create /data owned by `bun` so new volumes (docker run -v or compose) inherit that owner.
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
# Commit shown in the dashboard (set by CI). Last, so a new commit doesn't invalidate the layers above.
ARG BEACON_COMMIT=""
ENV BEACON_COMMIT=$BEACON_COMMIT
EXPOSE 3000
USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "src/index.ts"]
