# The speech model (SenseVoice, int8) and the voice detector (Silero), as sherpa-onnx publishes them. Where GitHub is slow,
# pass a directory holding the same files: --build-context speech-model=<dir with model.tar.bz2 and silero_vad.onnx>.
FROM scratch AS speech-model
ADD https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2 /model.tar.bz2
ADD https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx /silero_vad.onnx

FROM node:24.14.0-bookworm-slim
ARG DEBIAN_MIRROR=http://deb.debian.org
RUN sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends bzip2 ffmpeg \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/speech
RUN --mount=type=bind,from=speech-model,target=/mnt/model \
    echo "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e  /mnt/model/model.tar.bz2" | sha256sum -c - \
 && echo "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6  /mnt/model/silero_vad.onnx" | sha256sum -c - \
 && mkdir model \
 && tar xjf /mnt/model/model.tar.bz2 -C model --strip-components=1 --no-same-owner --wildcards '*/model.int8.onnx' '*/tokens.txt' \
 && install -m 0644 /mnt/model/silero_vad.onnx model/
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY speech.mjs server.mjs healthcheck.mjs ./
USER node
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 CMD ["node", "healthcheck.mjs"]
CMD ["node", "server.mjs"]
