FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY shared/package.json shared/
COPY simulator/package.json simulator/
COPY web/package.json web/
RUN npm ci --workspace backend --workspace shared --omit=dev
COPY shared shared
COPY backend backend
WORKDIR /app/backend
USER node
# Node 24 runs TypeScript directly, so there is no build step
CMD ["node", "src/server.ts"]
