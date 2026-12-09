# syntax=docker/dockerfile:1
# Build: docker build --secret id=FACTORIA_NPM_TOKEN -t my-app .   (the token is required: see the install step)
FROM node:26-alpine AS build
WORKDIR /app
RUN npm install --global pnpm@12.16.1
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* .npmrc* ./
# @factoria-js/* comes from GitHub Packages, which needs a token even for a public package. The token exists
# only while this step runs: it is not in any layer and not in the final image.
RUN --mount=type=secret,id=FACTORIA_NPM_TOKEN,env=FACTORIA_NPM_TOKEN \
    if [ -z "${FACTORIA_NPM_TOKEN:-}" ]; then \
      echo "FACTORIA_NPM_TOKEN is required: build with --secret id=FACTORIA_NPM_TOKEN (a GitHub token with read:packages)" >&2; \
      exit 1; \
    fi; \
    export pnpm_config__auth="{\"https://npm.pkg.github.com/\":{\"@factoria-js\":{\"authToken\":\"${FACTORIA_NPM_TOKEN}\"}}}"; \
    if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi
COPY . .
RUN pnpm run build
RUN pnpm prune --prod

FROM node:26-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
USER node
# Docker marks the container unhealthy when the app stops answering: /health/live (from @factoria-js/health) answers
# 200 while the process runs, without touching the database. Node's fetch, as the image has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/bin/server.js"]
