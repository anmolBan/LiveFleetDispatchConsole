FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY shared/package.json shared/
COPY simulator/package.json simulator/
COPY web/package.json web/
RUN npm ci --workspace simulator --workspace shared --omit=dev
COPY shared shared
COPY simulator simulator
# The latency check logs in as a demo dispatcher
COPY backend/seed/dispatchers.json backend/seed/
WORKDIR /app/simulator
USER node
ENTRYPOINT ["node", "src/main.ts"]
CMD ["normal-shift"]
