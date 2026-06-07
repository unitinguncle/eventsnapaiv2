# ── EventSnapAI Node.js App ───────────────────────────────────────────────────
FROM node:20-alpine

# Build tools needed for bcrypt and sharp native bindings
RUN apk add --no-cache python3 make g++

WORKDIR /app

# Install dependencies first (separate layer — cached unless package.json changes)
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application source
COPY src/    ./src/
COPY public/ ./public/

# Temp upload directory (also bind-mounted from host)
RUN mkdir -p /tmp/evsnap /tmp/evsnap/failed

EXPOSE 3002
EXPOSE 9091

HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD wget -qO- http://localhost:3002/health || exit 1

CMD ["node", "src/server.js"]
