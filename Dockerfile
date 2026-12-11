FROM golang:1.27.0 AS hey-build
ARG HEY_REPO=swheel33/hey-cli
ARG HEY_REF=0488c29d77c2be0f7c6ebb9201266e154089ff12
WORKDIR /src
RUN set -eu; \
    curl -fsSL "https://github.com/${HEY_REPO}/archive/${HEY_REF}.tar.gz" | tar -xz --strip-components=1; \
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/hey ./cmd/hey

FROM oven/bun:1.4.0 AS build
WORKDIR /app
COPY --from=hey-build /out/hey /usr/local/bin/hey
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY src ./src
COPY tests ./tests
RUN bun run typecheck && bun test
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.0-slim
COPY --from=hey-build /out/hey /usr/local/bin/hey
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
COPY package.json ./
RUN useradd --uid 10001 app && mkdir -p /data && chown app:app /data
ENV HOME=/data/home \
    XDG_CONFIG_HOME=/data/home/.config \
    XDG_DATA_HOME=/data/home/.local/share \
    HEY_NO_KEYRING=1
USER app
VOLUME ["/data"]
ENTRYPOINT ["bun", "run", "src/main.ts"]
CMD ["run"]
