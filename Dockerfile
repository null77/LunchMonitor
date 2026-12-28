# LunchMonitor's web page and scheduler (packages/server). The version of Bun matches .github/workflows/ci.yml.
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts && bun run build:server

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d
ARG VERSION=dev
ENV LUNCHMONITOR_VERSION=$VERSION LUNCHMONITOR_DATA=/data LUNCHMONITOR_PUBLIC=/app/public PORT=8080 NODE_ENV=production
COPY --from=build /src/packages/server/dist/server.js /app/server.js
COPY --from=build /src/packages/server/public /app/public
WORKDIR /app
USER 10061:10061
ENTRYPOINT ["bun", "/app/server.js"]
