from fastapi import APIRouter

from app.services import tasks

router = APIRouter(prefix="/v1/tasks")


@router.get("/")
def list_tasks_endpoint():
    return tasks.get_all_tasks()


@router.post("/")
def create_task_endpoint():
    return tasks.enqueue_task("demo")


@router.websocket("/stream")
async def task_stream():
    pass
