# RuralCare API + chat page (Node). Build from the repository root:
#   docker build -f apps/api/Dockerfile .
FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

# npm workspaces: the lockfile lives at the root
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --omit=dev --workspace apps/api && npm cache clean --force

COPY apps/api/src apps/api/src
COPY apps/api/data apps/api/data
# data/providers.json (which official website belongs to which insurer; no customer data) is written at run time
RUN chown -R node:node apps/api/data
USER node

ENV HOST=0.0.0.0 PORT=4100
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4100/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "apps/api/src/server.js"]
