FROM node:24-bookworm-slim
WORKDIR /app
COPY proxy.js ./
USER node
EXPOSE 3128
ENV SENTINEL_MODE=log
# log mode permits only ports 80 and 443; set SENTINEL_ALLOW_PORTS to widen
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:3129/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "proxy.js"]
