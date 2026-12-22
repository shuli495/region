FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1 REGION_STANDALONE=true
RUN npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3099 HOSTNAME=0.0.0.0 OVERSEAS_PYTHON=/opt/overseas/bin/python
ENV PATH="/opt/overseas/bin:${PATH}"
COPY scripts/overseas-requirements.txt /tmp/overseas-requirements.txt
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && python3 -m venv /opt/overseas \
    && /opt/overseas/bin/pip install --no-cache-dir -r /tmp/overseas-requirements.txt \
    && rm -rf /var/lib/apt/lists/* /tmp/overseas-requirements.txt
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/data ./data
COPY --from=build --chown=node:node /app/config/overseas ./config/overseas
COPY --from=build --chown=node:node /app/scripts/overseas*.py ./scripts/
RUN mkdir -p /app/tmp /home/node/.region/overseas && chown -R node:node /app/tmp /home/node/.region /app/data
USER node
EXPOSE 3099
CMD ["node", "server.js"]
