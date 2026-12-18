FROM node:22-alpine

# Install ImageMagick so Linux/Docker automatically compresses outputs to <=500KB 1688 JPGs
RUN apk add --no-cache imagemagick

WORKDIR /app

COPY server ./server
COPY public ./public
COPY README.md ./

RUN mkdir -p /app/data/uploads /app/data/outputs /app/local /app/exports

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3788

EXPOSE 3788

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3788/healthz || exit 1

CMD ["node", "server/index.mjs"]
