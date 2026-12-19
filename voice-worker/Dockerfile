# Curevie voice worker (R-013 phase 1c). Outbound connections only: LiveKit on the Docker network, the backend on
# the Docker network, and the speech/model providers on the internet. No published port.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app

RUN useradd --create-home --uid 10001 curevie
COPY requirements.txt .
RUN pip install -r requirements.txt

COPY curevie_voice ./curevie_voice
USER curevie
# The voice-activity and turn-detection models are downloaded at build time, not on the first call.
# Three tries of at most 10 minutes each: a dropped or stuck connection to the model host should neither fail nor
# freeze a deploy.
RUN for try in 1 2 3; do timeout 600 python -m curevie_voice.main download-files && exit 0; \
      echo "model download failed (try $try)"; sleep 15; done; exit 1

CMD ["python", "-m", "curevie_voice.main", "start"]
