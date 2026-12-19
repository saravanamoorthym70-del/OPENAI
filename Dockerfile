# Multi-stage production container for Ultron Web/API Bridge
FROM node:22-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci

COPY frontend/package*.json ./frontend/
RUN npm --prefix frontend ci

COPY . .
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV ULTRON_REQUIRE_AUTH=1

# Run as non-root user
RUN useradd -m -u 10001 ultron && mkdir -p /home/ultron/.config/ultron && chown -R ultron:ultron /app /home/ultron

COPY --from=builder --chown=ultron:ultron /app/package*.json ./
COPY --from=builder --chown=ultron:ultron /app/node_modules ./node_modules
COPY --from=builder --chown=ultron:ultron /app/server.ts ./server.ts
COPY --from=builder --chown=ultron:ultron /app/server ./server
COPY --from=builder --chown=ultron:ultron /app/frontend/dist ./frontend/dist
COPY --from=builder --chown=ultron:ultron /app/frontend/package.json ./frontend/package.json

USER ultron
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npx", "tsx", "server.ts"]
