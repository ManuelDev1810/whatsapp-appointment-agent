FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_FILE=/data/db.json BUSINESS_CONFIG=/app/config/business.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY public ./public
COPY config ./config
COPY package.json ./
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "dist/server.js"]
