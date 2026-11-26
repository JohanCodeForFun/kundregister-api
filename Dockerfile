FROM public.ecr.aws/docker/library/node:22-alpine
WORKDIR /app
ARG COMMIT=lokal
ENV COMMIT=$COMMIT
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
USER node
EXPOSE 3000
CMD ["node", "server.js"]