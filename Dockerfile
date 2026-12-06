FROM node:22-alpine

RUN apk add --no-cache python3 poppler-utils

WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4173

COPY --chown=node:node package.json server.mjs LICENSE ./
COPY --chown=node:node server/ ./server/
COPY --chown=node:node web/ ./web/
COPY --chown=node:node bridge/ ./bridge/
COPY --chown=node:node assets/ ./assets/
COPY --chown=node:node index.html app.js styles.css sw.js manifest.webmanifest ./

# New named volumes inherit the ownership and permissions of this directory.
RUN mkdir -p /app/.data && chown node:node /app/.data && chmod 700 /app/.data

USER node
EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:4173/healthz || exit 1

CMD ["node", "server.mjs"]
