from app.db import repo
# Intentional circular dependency with app.workers for syne check demo.
from app.workers import dispatcher


def get_all_tasks() -> list[dict]:
    return repo.list_tasks()


def enqueue_task(title: str) -> dict:
    task = repo.create_task_record(title)
    dispatcher.schedule_background_job(task["id"])
    return task
