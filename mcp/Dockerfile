# The handwriting MCP server. Build from this folder (mcp/):
#   docker build -t handschrift-mcp .
# Only Node.js 22 is needed; node:22-slim exists for linux/amd64 and linux/arm64, and the
# engine runs as WebAssembly, so there is nothing native to compile.
# NODE_IMAGE: another registry's copy of the same image, if Docker Hub refuses
# (e.g. --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:22-slim)
ARG NODE_IMAGE=node:22-slim
FROM ${NODE_IMAGE}

ENV NODE_ENV=production HANDSCHRIFT_DATA=/data PORT=8080 TZ=Europe/Berlin

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src/ src/
COPY vendor/ vendor/

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.js"]
