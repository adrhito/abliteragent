# The dedicated Linux machine the agent works in: shell, files, a real browser and a virtual desktop.
FROM node:24-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium xvfb xdotool scrot wmctrl x11-utils x11-xserver-utils fonts-liberation fonts-noto-color-emoji \
      ca-certificates curl git python3 python3-pip jq unzip zip tini procps \
    && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1001 -s /bin/bash worker \
    && mkdir -p /home/worker/worker-files /home/worker/worker-logs /home/worker/worker-browser-profile \
    && chown -R worker:worker /home/worker
WORKDIR /opt/worker
COPY worker/ /opt/worker/
COPY docker/worker-entrypoint.sh /opt/worker-entrypoint.sh
RUN chmod +x /opt/worker-entrypoint.sh
USER worker
ENV DISPLAY=:99 WORKER_BIND=0.0.0.0 WORKER_ALLOW_ANY_INTERFACE=true WORKER_PORT=8787 \
    WORKER_ROOT=/home/worker/worker-files WORKER_LOG_DIR=/home/worker/worker-logs \
    WORKER_BROWSER_PROFILE=/home/worker/worker-browser-profile WORKER_BROWSER_PATH=/usr/bin/chromium \
    WORKER_BROWSER_NO_SANDBOX=true WORKER_BROWSER_HEADED=true
VOLUME ["/home/worker/worker-files", "/home/worker/worker-browser-profile"]
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/worker-entrypoint.sh"]
