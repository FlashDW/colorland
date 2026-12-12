# The game server as a hosting service runs it (see "Put it online" in the README).
FROM node:26-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Type-check and build the client; a broken build stops the update and keeps the old version live.
RUN npm run build && npm prune --omit=dev --no-audit --no-fund
ENV NODE_ENV=production
# Hosts usually set PORT themselves; 8080 is the default anywhere else.
ENV PORT=8080
EXPOSE 8080
CMD ["node", "--import", "tsx", "server/index.ts", "--production"]
