FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY README.md LICENSE ./
ENV BUGPACKET_DATA_DIR=/tmp/bugpacket-evidence
CMD ["node", "src/server.js"]







