# Marcel Deck — image for Docker / Docker Hub (linux/amd64 and linux/arm64).
FROM node:22-bookworm-slim

# Tools Claude Code uses most often. Add the ones your projects need (python libs, go, rust…).
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates curl ripgrep jq less procps openssh-client python3 python3-pip python3-venv build-essential \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev \
 && BIN="$(ls -d /app/server/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude | grep -v musl | head -1)" \
 && ln -s "$BIN" /usr/local/bin/claude \
 && claude --version

COPY server/*.mjs ./server/
COPY web ./web
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENV DECK_RUNTIME=docker HOST=0.0.0.0 PORT=3737 DATA_DIR=/data PUBLIC_DIR=/app/web
EXPOSE 3737
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "/app/server/server.mjs"]
