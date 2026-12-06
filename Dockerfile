# WINJO OS: one image for the web app, the worker and migrations (they differ only in their command).
# Used by docker-compose.yml on a laptop or a VPS. On Vercel this file is not used.
FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 3000
# Web app by default; compose runs the worker and migrations from the same image with other commands.
CMD ["npx", "next", "start", "-H", "0.0.0.0", "-p", "3000"]
