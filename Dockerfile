# syntax=docker/dockerfile:1

# ---- base ----
FROM node:22-slim AS base
WORKDIR /app
ENV NODE_ENV=production
# openssl is required by the Prisma engines
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# ---- build: full deps, prisma client, nest build ----
FROM base AS build
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json tsconfig.build.json nest-cli.json ./
# prisma.config.ts needs a URL at generate time; it is never used to connect
RUN DATABASE_URL=postgresql://placeholder:placeholder@localhost:5432/placeholder npx prisma generate
COPY src ./src
RUN npm run build

# ---- migrate: one-shot job image (needs the prisma CLI and the compiled seed) ----
FROM build AS migrate
ENV NODE_ENV=production
# Apply migrations, then the idempotent RBAC seed (catalog, roles, bootstrap admin)
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/src/seed"]

# ---- prod-deps: production dependencies only ----
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- runtime ----
FROM base AS runtime
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3007
# Reachable from outside the container (the app defaults to loopback).
ENV HOST=0.0.0.0

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3007)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/src/main"]
