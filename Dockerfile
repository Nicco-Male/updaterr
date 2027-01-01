# --- whisper.cpp: speech language recognition (verify that an "eng" track is not actually Czech) ---
FROM alpine:3.24 AS whisper
# vulkan-headers, vulkan-loader-dev, shaderc (glslc) and spirv-headers: build whisper.cpp for the GPU
RUN apk add --no-cache build-base cmake git curl vulkan-headers vulkan-loader-dev shaderc spirv-headers
ARG WHISPER_VERSION=v1.9.4
RUN git clone --depth 1 --branch ${WHISPER_VERSION} https://github.com/ggml-org/whisper.cpp /src
# Two binaries: CPU and Vulkan (GPU). If GPU fails or is unavailable, the CPU binary performs the work.
RUN cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DGGML_NATIVE=OFF \
 && cmake --build /build -j"$(nproc)" --target whisper-cli \
 && strip /build/bin/whisper-cli
RUN cmake -S /src -B /build-vk -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DGGML_NATIVE=OFF -DGGML_VULKAN=ON \
 && cmake --build /build-vk -j"$(nproc)" --target whisper-cli \
 && strip /build-vk/bin/whisper-cli
# Multilingual "base" and more precise "small" models (especially for GPU) with q8_0 quantization: practically
# the same accuracy as full models, but 82 MB and 264 MB instead of 148 MB and 488 MB. Keep original filenames.
# Also Silero VAD (detects speech segments) and a short English recording to verify the GPU.
RUN mkdir /models \
 && curl -fL --retry 3 -o /models/ggml-base.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin \
 && curl -fL --retry 3 -o /models/ggml-small.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q8_0.bin \
 && curl -fL --retry 3 -o /models/ggml-silero.bin https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin \
 && cp /src/samples/jfk.wav /models/jfk.wav

# --- ffmpeg/ffprobe: only what the app requires ---
# Alpine ffmpeg pulls in dozens of libraries (x264/x265, AV1 encoders, VA-API, X11, PulseAudio...) for ~150 MB.
# Build statically without external libraries: include all built-in demuxers, parsers and decoders
# (ffprobe and audio decoding), PCM output to WAV and pipe, and tempo adjustment for donor audio with a different
# speed (PAL 25 vs 23.976 fps): atempo/asetrate filters, built-in E-AC-3/AC-3/AAC encoders, output to MKA.
# Read only from files and pipes.
FROM alpine:3.24 AS ffmpeg
RUN apk add --no-cache build-base nasm curl xz zlib-dev zlib-static
ARG FFMPEG_VERSION=8.1.3
RUN curl -fL --retry 3 https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz | tar -xJ -C / \
 && cd /ffmpeg-${FFMPEG_VERSION} \
 && ./configure --prefix=/opt/ffmpeg --enable-static --disable-shared --extra-ldflags=-static \
      --disable-autodetect --enable-zlib --disable-debug --disable-doc --disable-ffplay \
      --disable-network --disable-devices --disable-hwaccels \
      --disable-encoders --enable-encoder=pcm_s16le,eac3,ac3,aac \
      --disable-muxers --enable-muxer=wav,pcm_s16le,matroska \
      --disable-protocols --enable-protocol=file,pipe \
      --disable-filters --enable-filter=aresample,aformat,anull,atrim,null,trim,format,scale,atempo,asetrate \
 && make -j"$(nproc)" && make install && strip /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe \
 && rm -rf /ffmpeg-${FFMPEG_VERSION}
# Verify 16 kHz mono WAV conversion (for Whisper), PCM output to pipe (for synchronization check),
# and tempo conversion to MKA (as for a 25 fps donor).
COPY --from=whisper /models/jfk.wav /tmp/jfk.wav
RUN /opt/ffmpeg/bin/ffmpeg -v error -y -ss 1 -t 5 -i /tmp/jfk.wav -map 0:0 -ac 1 -ar 16000 -c:a pcm_s16le /tmp/out.wav \
 && /opt/ffmpeg/bin/ffmpeg -v error -i /tmp/jfk.wav -map 0:0 -ac 1 -ar 8000 -f s16le pipe:1 > /dev/null \
 && /opt/ffmpeg/bin/ffprobe -v error -print_format json -show_streams -show_format /tmp/out.wav > /dev/null \
 && /opt/ffmpeg/bin/ffmpeg -v error -y -i /tmp/jfk.wav -map 0:0 -af atempo=0.95904 -ac 2 -ar 48000 -c:a eac3 -b:a 192k -metadata:s:a:0 language=cze -f matroska /tmp/t1.mka \
 && /opt/ffmpeg/bin/ffmpeg -v error -y -i /tmp/jfk.wav -map 0:0 -af asetrate=15344.6,aresample=16000 -c:a aac -b:a 128k -f matroska /tmp/t2.mka \
 && /opt/ffmpeg/bin/ffprobe -v error -show_streams /tmp/t1.mka | grep -q codec_name=eac3 \
 && rm /tmp/*.wav /tmp/*.mka

# --- aplikace ---
# Minimal Alpine with Node.js from packages instead of official node image (which includes npm and yarn).
FROM alpine:3.24
# MESA_SHADER_CACHE_DIR: compiled GPU shaders survive a new container (otherwise they are regenerated).
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 MESA_SHADER_CACHE_DIR=/data/cache/mesa
# nodejs + icu-data-full: Czech in toLocaleDateString('cs-CZ'), mkvtoolnix: merge tracks into one MKV,
# libgomp: whisper.cpp threads, vulkan-loader + mesa-vulkan-ati: Vulkan driver for AMD GPUs.
# Remove the Gallium library for OpenGL/GBM from mesa (a Vulkan dependency); Vulkan does not use it.
RUN apk add --no-cache nodejs icu-data-full mkvtoolnix libgomp vulkan-loader mesa-vulkan-ati \
 && rm -f /usr/lib/libgallium-*.so /usr/lib/gbm/dri_gbm.so \
 && addgroup -g 1000 node && adduser -u 1000 -G node -s /bin/sh -D node
COPY --from=ffmpeg /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /usr/local/bin/
COPY --from=whisper /build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper /build-vk/bin/whisper-cli /usr/local/bin/whisper-cli-vulkan
COPY --from=whisper /models /models
WORKDIR /app
# No npm dependencies - only Node.js
COPY package.json ./
COPY src ./src
COPY public ./public
COPY public-classic ./public-classic
# Svazek bez připojené složky hostitele přebírá vlastníka odsud: bez toho by patřil rootu a stav by nešel uložit
RUN mkdir /data && chown node:node /data
VOLUME /data
EXPOSE 8080
USER node
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
CMD ["node", "src/server.js"]
