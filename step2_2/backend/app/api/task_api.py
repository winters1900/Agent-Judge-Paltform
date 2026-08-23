from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.repositories.run_repository import RunRepository
from app.repositories.task_repository import TaskRepository
from app.schemas.common import PageResponse
from app.schemas.run import EvaluationRunResponse
from app.schemas.task import EvaluationTaskCreate, EvaluationTaskResponse, EvaluationTaskUpdate
from app.services.evaluation.runner import launch_run
from app.services.pagination_service import paginate
from app.services.run_service.run_manager import RunManager
from app.services.task_service.task_manager import TaskManager

router = APIRouter(prefix="/api/v1/evaluation-tasks", tags=["evaluation-tasks"])


def get_task_manager(db: Session = Depends(get_db)) -> TaskManager:
    return TaskManager(TaskRepository(db))


def get_run_manager(db: Session = Depends(get_db)) -> RunManager:
    return RunManager(RunRepository(db))


@router.post("", response_model=EvaluationTaskResponse)
def create_task(payload: EvaluationTaskCreate, manager: TaskManager = Depends(get_task_manager)):
    task = manager.create_task(payload)
    return task


@router.get("", response_model=PageResponse[EvaluationTaskResponse])
def list_tasks(
    name: str | None = Query(default=None),
    status: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=200),
    manager: TaskManager = Depends(get_task_manager),
):
    items = manager.list_tasks(name=name, status=status)
    return paginate(items, page=page, page_size=page_size)


@router.get("/{task_id}", response_model=EvaluationTaskResponse)
def get_task(task_id: int, manager: TaskManager = Depends(get_task_manager)):
    task = manager.get_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@router.put("/{task_id}", response_model=EvaluationTaskResponse)
def update_task(
    task_id: int,
    payload: EvaluationTaskUpdate,
    manager: TaskManager = Depends(get_task_manager),
):
    try:
        task = manager.update_task(task_id, payload)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@router.delete("/{task_id}")
def delete_task(task_id: int, manager: TaskManager = Depends(get_task_manager)):
    try:
        deleted = manager.delete_task(task_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="Task not found")
    return {"message": "deleted"}


@router.post("/{task_id}/run", response_model=EvaluationRunResponse)
async def run_task(
    task_id: int,
    manager: TaskManager = Depends(get_task_manager),
    run_manager: RunManager = Depends(get_run_manager),
):
    """一键发起评测：为任务创建一次运行并立即后台执行。"""
    task = manager.get_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    if task.status == "archived":
        raise HTTPException(status_code=409, detail="已归档任务不可执行")
    active_runs = run_manager.list_runs(task_id=task_id)
    if any(run.status in {"queued", "running", "paused"} for run in active_runs):
        raise HTTPException(status_code=409, detail="该任务已有运行中的评测")
    run = run_manager.start_run(task_id=task_id)
    manager.mark_pending(task_id)
    launch_run(run.id)
    return run
