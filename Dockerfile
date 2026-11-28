# Hosted Scanify MCP server (Streamable HTTP). Railway: Root Directory = scanify-mcp.
# Needs: SCANIFY_API_KEY (partner key) and MCP_PROXY_TOKEN for pay-per-call
# through a proxy; without them it still serves callers who bring their own key.
FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
USER node
EXPOSE 3002
CMD ["node", "src/http.js"]
