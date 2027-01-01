FROM node:22-alpine
WORKDIR /app
COPY package.json server.js lock.js ./
COPY public ./public
ENV WEB_HOST=0.0.0.0
USER node
EXPOSE 8080
CMD ["node", "server.js"]
