FROM oven/bun:1.3.11-slim@sha256:478281fdd196871c7e51ba6a820b7803a8ae97042ec86cdbc2e1c6b6626442d9
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src/ ./src/
ENV NODE_ENV=production PORT=4328 HOST=0.0.0.0 DATABASE_PATH=/data/relay.sqlite
USER bun
EXPOSE 4328
CMD ["bun", "run", "src/index.ts"]
