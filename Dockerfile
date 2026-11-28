# The Kunavo MCP server over stdio. Built from this repository's source.
#
#   docker build -t kunavo-mcp .
#   docker run -i --rm -e KUNAVO_API_KEY=sk-kn-... kunavo-mcp
#
# For Streamable HTTP instead, behind a proxy that terminates TLS:
#   docker run -p 127.0.0.1:3920:3920 kunavo-mcp --http --host 0.0.0.0
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json README.md LICENSE ./
USER node
ENTRYPOINT ["node", "dist/index.js"]
