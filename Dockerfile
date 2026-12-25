# The image Ops releases (ops.toml). Two @quantself packages come from a tailnet-only host, so the builder must reach it.

FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run typecheck && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS server
ARG OPS_REVISION=
ENV NODE_ENV=production OPS_REVISION=$OPS_REVISION HOME=/tmp
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/server server
COPY --from=build /app/web/dist web/dist
COPY deploy/ops deploy/ops
# The fallback sign-in: ENV_FILE=/dev/null bash scripts/sign-in-link.sh <email>, inside the container.
COPY scripts/sign-in-link.sh scripts/
USER 1100:1100
CMD ["node", "server/dist/index.js"]
