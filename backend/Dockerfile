# EcoHealth Lens API, for a Hugging Face Docker Space (deploy/hf-space) or any
# Docker host. With 2 GB of memory or more, label photos are read with
# PaddleOCR (services/paddleOcr.js); below that, with Tesseract.
FROM node:24-bookworm-slim

ENV NODE_ENV=production
# Hugging Face sends traffic to the Space card's app_port.
ENV PORT=7860
# On linux/x64, onnxruntime-node's install script downloads its CUDA (GPU)
# libraries; PaddleOCR runs on the CPU here.
ENV ONNXRUNTIME_NODE_INSTALL=skip

# Hugging Face runs the container as UID 1000, the image's `node` user.
WORKDIR /app
RUN chown node:node /app
USER node

COPY --chown=node:node package.json package-lock.json ./
# onnxruntime-node ships binaries for every OS; only the Linux ones are kept.
RUN npm ci --omit=dev --no-audit --no-fund \
  && rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 \
  && npm cache clean --force

COPY --chown=node:node . .

EXPOSE 7860
CMD ["node", "server.js"]
