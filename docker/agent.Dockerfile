# The assistant itself: dashboard, agent loop, Telegram/SMS connectors. Talks to ollama and worker over the private compose network.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY scripts ./scripts
RUN mkdir -p /app/data /app/workspace && chown -R node:node /app
USER node
ENV CONTAINER_MODE=true HOST=0.0.0.0 PORT=3210 WEBHOOK_PORT=3211 DATA_DIR=/app/data WORKSPACE_DIR=/app/workspace SHELL_ENABLED=false
VOLUME ["/app/data", "/app/workspace"]
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3210/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
COPY --chmod=755 docker/agent-entrypoint.sh /opt/agent-entrypoint.sh
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/agent-entrypoint.sh"]
