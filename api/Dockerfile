FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js contacts.js entries.js log.js radio.js repeaters.js ./
ENV API_HOST=0.0.0.0
USER node
EXPOSE 8081
CMD ["node", "server.js"]
