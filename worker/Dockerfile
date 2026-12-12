FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1
COPY worker/pyproject.toml ./
COPY worker/bleatsky_worker ./bleatsky_worker
RUN pip install --no-cache-dir .
EXPOSE 3001
CMD ["python", "-m", "bleatsky_worker.main"]
