# LunchMonitor's web page and scheduler (packages/server). The version of Bun matches .github/workflows/ci.yml.
FROM oven/bun:1.3.14-slim@sha256:d56a2534ffd262e92c12fd3249d3924d296d97086da773f821d7d0477435ea04 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts && bun run build:server

FROM oven/bun:1.3.14-slim@sha256:d56a2534ffd262e92c12fd3249d3924d296d97086da773f821d7d0477435ea04
ARG VERSION=dev
ENV LUNCHMONITOR_VERSION=$VERSION LUNCHMONITOR_DATA=/data LUNCHMONITOR_PUBLIC=/app/public PORT=8080 NODE_ENV=production
COPY --from=build /src/packages/server/dist/server.js /app/server.js
COPY --from=build /src/packages/server/public /app/public
WORKDIR /app
USER 10061:10061
ENTRYPOINT ["bun", "/app/server.js"]
