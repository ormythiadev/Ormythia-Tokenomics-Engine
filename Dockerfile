# Bot image for container hosts (Railway). One image, three services: set ROLE=keeper|publisher|watchdog.
# Build context = repo root (the bots read the program IDLs from idls/).
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY keeper/package.json keeper/package-lock.json keeper/
RUN cd keeper && npm ci --omit=dev --no-audit --no-fund --ignore-scripts && npm cache clean --force
COPY idls/ idls/
COPY keeper/ keeper/
# Persistent state (snapshots, oracle/watchdog state, locks) lives on a volume mounted at /data.
# Railway mounts volumes owned by root, so the process runs as root inside the container.
CMD ["node", "keeper/scripts/daemon.ts"]
