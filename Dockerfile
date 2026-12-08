# Cutlist in hosted mode. Builds for whatever the machine is (arm64 on the DGX Spark).
# No npm install: the app uses only Node's built-ins (node:sqlite needs Node 22.13+).
FROM node:24-bookworm-slim

# ffmpeg/ffprobe let the assistant look at attached videos.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chown=node:node . .

ENV NODE_ENV=production \
    CUTLIST_MODE=hosted \
    CUTLIST_DATA=/data \
    HOST=0.0.0.0 \
    PORT=4321

RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 4321

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4321/api/auth/config').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
