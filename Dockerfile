FROM node:22-alpine

RUN apk add --no-cache ffmpeg python3 py3-pip ca-certificates tini \
  && pip install --no-cache-dir --break-system-packages -U yt-dlp

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV NODE_ENV=production
ENTRYPOINT ["tini", "--"]
CMD ["node", "src/index.js"]
