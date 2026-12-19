FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be AS build
COPY --from=ghcr.io/pnpm/pnpm:12.30.1@sha256:3124aecab7198bf53e203bad0cb9bb21e07840bffaad6482737bc7ec28c4a448 /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:$PATH"
WORKDIR /app
COPY --chmod=644 package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY --chmod=644 tsconfig.json ./
COPY --chown=node:node src ./src
RUN pnpm build

FROM build AS validation
COPY --chown=node:node scripts/validate-api.ts scripts/validation-report.ts ./scripts/
USER node
ENTRYPOINT ["node", "--import", "tsx", "scripts/validate-api.ts"]

FROM build AS production-dependencies
RUN pnpm prune --prod --ignore-scripts

FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/opt/browsers ALZA_DATA_DIR=/data PORT=3000
WORKDIR /app
COPY --from=production-dependencies --chmod=644 /app/package.json /app/pnpm-lock.yaml ./
COPY --from=production-dependencies /app/node_modules ./node_modules
RUN apt-get update && apt-get install -y --no-install-recommends xvfb xauth tini \
    && node node_modules/patchright/cli.js install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data && chmod 700 /data \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
    && chmod -R a+rX /opt/browsers
COPY --from=build /app/dist ./dist
COPY --chmod=755 scripts/entrypoint.sh ./scripts/entrypoint.sh
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "/app/scripts/entrypoint.sh"]
CMD ["--http"]
