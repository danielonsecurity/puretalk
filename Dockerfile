# PureTalk on Node (VPS / self-hosting). See docs/INSTALL.md.
#
#   docker compose up -d --build      server + web app (needs ../puretalk-webapp, see docker-compose.yml)
#   docker build --target server .    server only (API, Telegram, no web app)

# --- Web app (built for this same origin: the API is wherever the page came from) ---
# Built once on the build machine's own CPU: the result is the same files for every
# platform, and building it under emulation (arm64 on an amd64 runner) is very slow.
FROM --platform=$BUILDPLATFORM node:22-alpine AS webapp-build
WORKDIR /web
COPY --from=webapp package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
# Only what the build needs: never .env* files (keys, or a production API URL).
COPY --from=webapp index.html vite.config.ts tsconfig*.json tailwind.config.js postcss.config.js ./
COPY --from=webapp public ./public
COPY --from=webapp src ./src
# Optional build-time settings (they end up in the public JavaScript, so no secrets).
ARG VITE_GIPHY_API_KEY=
ARG VITE_GOOGLE_CLIENT_ID=
RUN VITE_API_URL= VITE_GIPHY_API_KEY=$VITE_GIPHY_API_KEY VITE_GOOGLE_CLIENT_ID=$VITE_GOOGLE_CLIENT_ID npx vite build --outDir /web/dist

# --- Server ---
FROM node:22-alpine AS server
WORKDIR /app
# su-exec: the entrypoint fixes the data folder's owner, then drops to 'node'.
RUN apk add --no-cache su-exec
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY schema.sql ./
COPY migrations ./migrations
COPY src ./src
# Database, uploaded media and the federation key live here; mount a volume. The
# app runs as 'node' (uid 1000); the entrypoint hands it the folder at start.
RUN mkdir -p /app/data && chown node:node /app/data
COPY deploy/entrypoint.sh /usr/local/bin/puretalk-entrypoint
# Staff roles from the command line: docker compose exec puretalk puretalk-admin admin you@example.com
# (As the app's user, so the database never gets files root owns.)
RUN printf '#!/bin/sh\ncmd="node --experimental-sqlite --no-warnings=ExperimentalWarning /app/src/platform/node/admin.js"\nif [ "$(id -u)" = "0" ]; then exec su-exec node $cmd "$@"; fi\nexec $cmd "$@"\n' > /usr/local/bin/puretalk-admin \
	&& chmod +x /usr/local/bin/puretalk-admin
VOLUME /app/data
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/puretalk-entrypoint"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8787/api/health >/dev/null || exit 1
CMD ["node", "--experimental-sqlite", "--no-warnings=ExperimentalWarning", "src/platform/node/server.js"]

# --- Server + web app (default) ---
FROM server AS full
COPY --from=webapp-build --chown=node:node /web/dist /app/webapp
ENV WEBAPP_DIR=/app/webapp
