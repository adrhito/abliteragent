#!/bin/bash
# Paste into EC2 "User data" (Ubuntu 24.04). Installs Docker and starts Abliteragent. See docs/CLOUD.md.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl git docker.io docker-compose-v2
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y -q nodejs
systemctl enable --now docker
usermod -aG docker ubuntu
[ -d /opt/abliteragent ] || git clone -q https://github.com/adrhito/abliteragent /opt/abliteragent
cd /opt/abliteragent
npm run vm:up
chown -R ubuntu:ubuntu /opt/abliteragent
