FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY bridge.py bridge_settings.py observer.py outbound.py own_radio.py repeaters.py packets.py ./
USER 10001
CMD ["python", "bridge.py"]
