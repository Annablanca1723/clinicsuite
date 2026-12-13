# syntax=docker/dockerfile:1
# Imagen de ClinicSuite: se construye UNA vez en el CI, se etiqueta con el commit y la misma imagen
# pasa por staging y después por producción (docs/DESPLIEGUE.md).
#   docker build --target web -t clinicsuite:<commit> .         → servidor web
#   docker build --target worker -t clinicsuite-worker:<commit> . → worker (cola de trabajos, src/worker)
#   docker build --target migraciones -t clinicsuite-mig:<commit> . → solo aplica migraciones
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Clave de las acciones de servidor de Next.js: se fija al construir. Todos los servidores usan la misma imagen
# (misma clave); si el CI la da como secreto, además se mantiene entre versiones (revisión PR 18, B6).
RUN --mount=type=secret,id=next_actions_key \
    if [ -s /run/secrets/next_actions_key ]; then export NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="$(cat /run/secrets/next_actions_key)"; fi; \
    npm run build && npm run build:worker

# Dependencias de producción para el worker (sin herramientas de desarrollo).
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Migraciones: paso propio, ANTES de desplegar, con el rol dueño de las tablas (nunca el de la aplicación).
FROM deps AS migraciones
USER node
ENV NODE_ENV=production
CMD ["npx", "prisma", "migrate", "deploy"]

FROM ${NODE_IMAGE} AS web
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    TZ=Europe/Zurich \
    PORT=3000 \
    HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
# Sin usuario root y con el sistema de ficheros de la imagen en solo lectura (docker run --read-only).
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health?check=live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]

# Worker: otro contenedor, otro límite de memoria. Si se cae, la web sigue (los trabajos esperan en la cola).
FROM ${NODE_IMAGE} AS worker
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    TZ=Europe/Zurich \
    WORKER_HEARTBEAT_FILE=/tmp/clinicsuite-worker-latido
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
# Cliente de Prisma ya generado (con el motor para esta plataforma).
COPY --from=build --chown=node:node /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build --chown=node:node /app/dist/worker.mjs ./worker.mjs
COPY --chown=node:node package.json ./
USER node
# Sano = el bucle ha escrito su latido (y ha llegado a la base) en los últimos 60 s.
HEALTHCHECK --interval=20s --timeout=3s --start-period=30s --retries=3 \
  CMD node -e "const f=require('fs');try{process.exit(Date.now()-Number(f.readFileSync(process.env.WORKER_HEARTBEAT_FILE,'utf8'))<60000?0:1)}catch{process.exit(1)}"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "worker.mjs"]
