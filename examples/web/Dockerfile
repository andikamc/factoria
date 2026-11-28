# syntax=docker/dockerfile:1
# Build: docker build -t my-app .   (from the GitHub Packages mirror: add --secret id=FACTORIA_NPM_TOKEN)
FROM node:26-alpine AS build
WORKDIR /app
RUN npm install --global pnpm@12.16.1
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* .npmrc* ./
# The optional registry token exists only while this step runs; it is not in any layer or in the final image.
# An empty or wrong token makes a registry answer 401 even for a public package, so the auth setting is
# only passed when a token was given.
RUN --mount=type=secret,id=FACTORIA_NPM_TOKEN,env=FACTORIA_NPM_TOKEN,required=false \
    if [ -n "${FACTORIA_NPM_TOKEN:-}" ]; then \
      export pnpm_config__auth="{\"https://registry.npmjs.org/\":{\"@factoria-js\":{\"authToken\":\"${FACTORIA_NPM_TOKEN}\"}}}"; \
    fi; \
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
CMD ["node", "dist/bin/server.js"]
