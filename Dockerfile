FROM node:22-slim AS builder

ARG UID=1000
ARG GID=1000
ARG USERNAME=appuser

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# 非rootユーザーを作成（ホストの UID/GID に合わせてボリューム権限を統一）
RUN groupadd --gid "${GID}" "${USERNAME}" \
 && useradd --uid "${UID}" --gid "${GID}" --no-create-home --shell /bin/sh "${USERNAME}"

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install

COPY tsconfig.json vitest.config.ts ./
COPY src/ ./src/
COPY test/ ./test/

RUN mkdir -p data result \
 && chown -R "${USERNAME}:${USERNAME}" /app

USER ${USERNAME}

CMD ["npx", "tsx", "src/pipeline.ts", "--concurrency", "3"]
