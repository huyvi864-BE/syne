from app.services import tasks


def schedule_background_job(task_id: int) -> str:
    return f"queued:{task_id}"


def refresh_pending() -> int:
    return len(tasks.get_all_tasks())
