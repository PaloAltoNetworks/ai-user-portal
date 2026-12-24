# Base images are pinned by digest (the multi-arch index), with the tag kept for reading. To update one,
# change the tag and its digest together: docker buildx imagetools inspect oven/bun:1.4-alpine
FROM oven/bun:1.4-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS build
WORKDIR /src
COPY package.json ./
COPY src ./src
COPY deploy/hosted.yaml deploy/rbac.yaml ./deploy/
RUN bun build src/main.js --compile --minify --outfile /portal

FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
# The compiled Bun runtime links against these on musl. apk upgrade takes the base image's security
# fixes that are out but not yet in a new base image (CI's container scan fails without them).
RUN apk upgrade --no-cache \
 && apk add --no-cache libstdc++ libgcc \
 && addgroup -S -g 10001 portal \
 && adduser -S -D -H -u 10001 -G portal -s /sbin/nologin portal
# Owned by root, so the portal user cannot modify its own binary.
COPY --from=build /portal /usr/local/bin/ai-user-portal
# Where the docker run command mounts a volume for the record of shown key values (STATE_DIR). A new named
# volume takes this folder's owner, so the portal user can write it.
RUN mkdir -p /var/lib/ai-user-portal && chown 10001:10001 /var/lib/ai-user-portal && chmod 700 /var/lib/ai-user-portal
ENV NODE_ENV=production PORT=3000
# Numeric UID:GID so Kubernetes runAsNonRoot can verify the user is not root.
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -T 3 -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
# No arguments: the user portal (the admin console runs on the admin's own machine).
CMD ["ai-user-portal"]
