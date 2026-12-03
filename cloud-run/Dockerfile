# Lean Kokoro-82M Cloud Run CPU container (~330 MB total, ~1-2s cold start)
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8080 \
    KOKORO_MODEL_PATH=/app/models/model_quantized.onnx

# Install ffmpeg for low-bandwidth MP3/Opus transcoding + curl to bake model weights into image
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

# Bake quantized Kokoro-82M timestamped ONNX weights into the image so cold starts never wait on Hugging Face
RUN mkdir -p /app/models \
  && curl -fsSL -o /app/models/model_quantized.onnx \
     "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped/resolve/main/onnx/model_quantized.onnx"

COPY engine ./engine
COPY voices ./voices
COPY server.mjs ./

EXPOSE 8080
CMD ["node", "server.mjs"]
