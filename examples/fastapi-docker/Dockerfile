FROM python:3.12-slim
ENV APP_ENV=production
EXPOSE 8000
CMD ["uvicorn", "app.api.tasks:app", "--host", "0.0.0.0", "--port", "8000"]
