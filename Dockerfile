# nevachat-mcp - MCP server over stdio. Run with `docker run -i` (no -t).

# ---- build stage: compile TypeScript, then drop dev dependencies ----
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
# --legacy-peer-deps: plain npm ci crashes with an npm arborist peer-dep bug.
# --ignore-scripts: no dependency install scripts run during the build.
RUN npm ci --legacy-peer-deps --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --legacy-peer-deps

# ---- runtime stage: production deps + compiled JS only ----
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# Unprivileged user that ships with the official node image.
USER node

ENTRYPOINT ["node", "dist/index.js"]
