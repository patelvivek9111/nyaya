# Nyaya server image. Built and run by deploy/docker-compose.yml; see
# docs/deployment.md. Nothing secret goes into the image: the data key, the
# Claude key and all case data stay outside it.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY vite.config.js ./
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
# ffmpeg takes still pictures from video; tini passes stop signals on, so the
# server saves its work before it exits.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg tini && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=8787 NYAYA_DATA_DIR=/data NYAYA_NO_DEMO=1
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/web/dist ./web/dist
COPY package.json ./
COPY server ./server
COPY law ./law
RUN mkdir -p /data /backups && chown node:node /data /backups
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/status').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
