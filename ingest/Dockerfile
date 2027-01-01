FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY ingest.py ingest_settings.py parsing.py ./
USER 10001
CMD ["python", "ingest.py"]
