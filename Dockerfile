FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node server.js index.html mq.js ./
RUN mkdir -p /data && chown node:node /data
USER node
ENV DASHBOARD_HOST=0.0.0.0 DASHBOARD_DATA_FILE=/data/dashboard.json
EXPOSE 18080
ENTRYPOINT ["node", "/app/server.js"]
