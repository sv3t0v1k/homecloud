ARG NODE_IMAGE=docker.io/library/node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
FROM ${NODE_IMAGE} AS base

# Signed Alpine security fixes apply to deps, builder and production runner.
# Alpine stable repositories rotate old revisions. Keep security floors, verify installed packages, and qualify the exact OCI output.
RUN set -eu; \
    set -- \
    'busybox>=1.37.0-r34' \
    'busybox-binsh>=1.37.0-r34' \
    'ssl_client>=1.37.0-r34' \
    'libcrypto3>=3.5.10-r0' \
    'libssl3>=3.5.10-r0' \
    'musl>=1.2.6-r3' \
    'musl-utils>=1.2.6-r3' \
    'zlib>=1.4-r0'; \
    apk add --no-cache --upgrade "$@" ffmpeg; \
    apk info --exists "$@"; \
    apk info -v; \
    ffmpeg -version

# SHA256 проверяется до запуска npm; установка из архива остаётся offline.
RUN node --input-type=module -e ' \
    import {mkdtempSync, writeFileSync, rmSync} from "node:fs"; \
    import {join} from "node:path"; \
    import {tmpdir} from "node:os"; \
    import {createHash} from "node:crypto"; \
    import {execFileSync} from "node:child_process"; \
    const temporary = mkdtempSync(join(tmpdir(), "homecloud-npm-")); \
    try { \
      const response = await fetch("https://registry.npmjs.org/npm/-/npm-11.21.2.tgz", {signal: AbortSignal.timeout(60000)}); \
      if (!response.ok) throw new Error("npm archive HTTP failure"); \
      const bytes = Buffer.from(await response.arrayBuffer()); \
      if (createHash("sha256").update(bytes).digest("hex") !== "8ad8563b81e71b90ef405b140bccf3ba9b5e7884ab210bd49ee4e2f4bc6f61f5") throw new Error("npm archive SHA256 mismatch"); \
      const archive = join(temporary, "npm.tgz"); \
      writeFileSync(archive, bytes); \
      execFileSync("npm", ["install", "--global", "--ignore-scripts", "--no-audit", "--no-fund", "--offline", "--cache", join(temporary, "cache"), archive], {stdio: "inherit"}); \
      if (execFileSync("npm", ["--version"], {encoding: "utf8"}).trim() !== "11.21.2") throw new Error("npm version mismatch"); \
    } finally { rmSync(temporary, {recursive: true, force: true}); }'

WORKDIR /app

RUN addgroup -g 1001 -S nodejs
RUN adduser -S nextjs -u 1001

FROM base AS deps
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

FROM base AS builder
RUN apk add --no-cache gcc musl-dev linux-headers
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN sh native/build.sh && npm run build

# Очищаем до COPY в runner. Полный builder остаётся доступен для тестов.
FROM builder AS runtime-dist
RUN find dist -type f \( -name '*.spec.js' -o -name '*.test.js' \
    -o -name '*-fixture.js' -o -name '*.map' -o -name '*.d.ts' \) -delete

FROM base AS runner
LABEL io.homecloud.share-policy="1"
LABEL io.homecloud.isolated-preview="1"
ENV NODE_ENV=production
WORKDIR /app

# Runtime запускает Node напрямую; global npm/npx и их зависимости здесь не нужны.
# Удаляется только tooling базового образа, production node_modules сохраняются.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
# Offline Office rendering is invoked only by the separately confined preview-worker.
RUN apk add --no-cache libreoffice-writer libreoffice-calc libreoffice-impress poppler-utils python3 font-dejavu

COPY --from=deps /app/node_modules ./node_modules
COPY --from=runtime-dist /app/dist ./dist
COPY --from=builder /app/native/secure-fs.node ./native/secure-fs.node
COPY --from=builder /app/native/external-read.node ./native/external-read.node
COPY --from=builder /app/native/external-publish.node ./native/external-publish.node
COPY --from=builder /app/native/nfs-identity.node ./native/nfs-identity.node
COPY --from=builder /app/native/nfs-append.node ./native/nfs-append.node
COPY --from=builder /app/native/preview-decoder ./native/preview-decoder
COPY --from=builder /app/native/office-decoder ./native/office-decoder
COPY --from=builder /app/native/office-kit ./native/office-kit
COPY --from=builder /app/package.json ./

# Новый named volume получает UID/mode через Docker copy-up. Existing volumes не chown.
# Bind mounts на Linux оператор готовит отдельно; VOLUME намеренно не объявляется (D1).
RUN mkdir -p /storage/.tmp && chown -R 1001:1001 /storage && chmod 700 /storage /storage/.tmp
RUN mkdir -p /run/homecloud-preview && chown 1001:65533 /run/homecloud-preview && chmod 700 /run/homecloud-preview
COPY docker ./docker

EXPOSE 3000

USER nextjs

ENTRYPOINT ["sh", "docker/entrypoint.sh"]
CMD ["node", "dist/main.js"]
