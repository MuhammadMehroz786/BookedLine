FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
# Writable only for the file-store fallback (when DATABASE_URL is not set).
RUN mkdir -p /app/data && chown node:node /app/data

# Railway injects PORT; the server listens on 0.0.0.0:$PORT (HTTP + WebSocket on the same port).
EXPOSE 3000
USER node
CMD ["node", "src/server.js"]
