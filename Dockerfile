# SONiC Virtual Hardware Lab — one long-running Node process serving the
# Next.js site, the session REST API and the WebSocket (server.ts).
# Works on Render, Railway, Fly.io or any Docker host. Not for Vercel
# (Vercel cannot run a custom server or hold WebSocket sessions).
FROM node:20-bookworm-slim

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json ./
# dev dependencies are needed at runtime too: server.ts is run with tsx
RUN npm ci --no-audit --no-fund

COPY . .
# prebuild vendors the packet-engine assets (pinned + sha256-checked), then next build
RUN npm run build

ENV NODE_ENV=production \
    PORT=3000 \
    SESSION_DIR=/data/sessions \
    SESSION_TTL_HOURS=24
# mount a persistent volume here so sessions survive restarts and redeploys
VOLUME ["/data"]
EXPOSE 3000

# node runs as PID 1 (tsx loaded in-process) so platform SIGTERM reaches server.ts,
# which flushes every session to disk before exiting
CMD ["node", "--import", "tsx", "server.ts"]
