FROM node:22-alpine

WORKDIR /app
COPY app.mjs start.mjs ./
COPY public ./public

ENV NODE_ENV=production
# Render 会注入 PORT，app.mjs 已支持 process.env.PORT
EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- "http://127.0.0.1:${PORT:-10000}/api/health" || exit 1

CMD ["node", "app.mjs"]
