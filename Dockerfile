# nevachat-mcp - MCP server. In this image it runs as an HTTP server on port 3001.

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

# Container default: long-running HTTP server. Publish the port on localhost
# only (-p 127.0.0.1:3001:3001) and put nginx in front for TLS.
ENV MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3001
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.MCP_HTTP_PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# Unprivileged user that ships with the official node image.
USER node

ENTRYPOINT ["node", "dist/index.js"]
