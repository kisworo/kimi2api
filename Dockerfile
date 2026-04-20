FROM node:20-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY . .

ENV PORT=8765
EXPOSE 8765

CMD ["node", "server.js"]
