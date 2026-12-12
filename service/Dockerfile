FROM node:20-slim AS build
WORKDIR /app
# better-sqlite3 is a native module; it needs a toolchain to build, but only here.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY service/package.json service/package-lock.json ./
RUN npm ci
COPY service/tsconfig.json ./
COPY service/src ./src
COPY service/scripts ./scripts
RUN npx tsc -p tsconfig.json

FROM node:20-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY service/package.json ./
COPY service/web ./web
COPY schema ./schema
ENV BLEATSKY_SCHEMA_PATH=/app/schema
EXPOSE 3000
CMD ["node", "dist/src/index.js"]
