FROM node:22-slim AS builder

ARG UID=1042
ARG GID=1042
ARG USERNAME=daisuke-a

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install

COPY tsconfig.json vitest.config.ts ./
COPY src/ ./src/
COPY test/ ./test/

RUN mkdir -p data result

CMD ["npx", "tsx", "src/pipeline.ts", "--concurrency", "3"]
