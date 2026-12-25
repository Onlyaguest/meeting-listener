FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts/build-board.mjs scripts/cohub-stage.mjs ./scripts/
RUN npm ci --omit=dev
COPY .agents/skills/cohub-board ./.agents/skills/cohub-board
COPY server.mjs ./
COPY lib ./lib
COPY public ./public
COPY data ./data
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
# 场景库存在 /app/data/usecases.json；要持久化就挂卷到 /app/data
CMD ["node", "server.mjs"]
