FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node transfer.js transfer-yaml.js transfer-queues.js transfer-ui.js server.js agent-rollout.js index.html agent-ui.js mq.js ./
RUN mkdir -p /data && chown node:node /data
USER node
ENV DASHBOARD_HOST=0.0.0.0 DASHBOARD_DATA_FILE=/data/dashboard.json
EXPOSE 18080
ENTRYPOINT ["node", "/app/server.js"]
