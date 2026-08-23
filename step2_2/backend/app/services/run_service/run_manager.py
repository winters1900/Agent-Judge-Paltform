from uuid import uuid4
from pathlib import Path

from app.core.config import settings
from app.models.run import EvaluationRun, EvaluationSampleResult
from app.repositories.run_repository import RunRepository
from app.schemas.run import RunCreate, SampleResultCreate


class RunManager:
    def __init__(self, run_repository: RunRepository) -> None:
        self.run_repository = run_repository

    def create_run(self, payload: RunCreate) -> EvaluationRun:
        run = EvaluationRun(
            run_code=payload.run_code,
            task_id=payload.task_id,
            status=payload.status,
            progress=payload.progress,
            current_sample_id=payload.current_sample_id,
            retry_count=payload.retry_count,
            summary=payload.summary,
            trace_id=payload.trace_id,
            error_message=payload.error_message,
            started_at=payload.started_at,
            ended_at=payload.ended_at,
        )
        return self.run_repository.create(run)

    def start_run(self, task_id: int, run_code: str | None = None) -> EvaluationRun:
        """创建一次处于 queued 状态的运行；真正的执行由 EvaluationEngine 后台异步完成。

        注意：本方法只负责落库，不再伪造样本结果。调用方应随后通过 runner.launch_run
        触发执行（见 run_api / task_api 的 /run、/start 端点）。
        """
        code = run_code or f"run_{uuid4().hex[:8]}"
        run = EvaluationRun(
            run_code=code,
            task_id=task_id,
            status="queued",
            progress=0,
            retry_count=0,
            summary="已排队，等待执行",
            trace_id=f"run_{code}",
        )
        return self.run_repository.create(run)

    def list_runs(self, task_id: int | None = None, status: str | None = None) -> list[EvaluationRun]:
        return self.run_repository.list(task_id=task_id, status=status)

    def get_run(self, run_id: int) -> EvaluationRun | None:
        return self.run_repository.get_by_id(run_id)

    def update_run(self, run_id: int, payload: RunCreate) -> EvaluationRun | None:
        run = self.run_repository.get_by_id(run_id)
        if run is None:
            return None
        run.run_code = payload.run_code
        run.task_id = payload.task_id
        run.status = payload.status
        run.progress = payload.progress
        run.current_sample_id = payload.current_sample_id
        run.retry_count = payload.retry_count
        run.summary = payload.summary
        run.trace_id = payload.trace_id
        run.error_message = payload.error_message
        run.started_at = payload.started_at
        run.ended_at = payload.ended_at
        return self.run_repository.update(run)

    def delete_run(self, run_id: int) -> bool:
        run = self.run_repository.get_by_id(run_id)
        if run is None:
            return False
        self._remove_generated_reports(run_id)
        self.run_repository.delete(run)
        return True

    def pause_run(self, run_id: int) -> EvaluationRun | None:
        run = self.run_repository.get_by_id(run_id)
        if run is None or run.status not in {"queued", "running"}:
            return None
        run.status = "paused"
        return self.run_repository.update(run)

    def resume_run(self, run_id: int) -> EvaluationRun | None:
        run = self.run_repository.get_by_id(run_id)
        if run is None or run.status != "paused":
            return None
        run.status = "running"
        return self.run_repository.update(run)

    def retry_run(self, run_id: int) -> EvaluationRun | None:
        run = self.run_repository.get_by_id(run_id)
        if run is None or run.status not in {"failed", "cancelled", "completed"}:
            return None
        # retry 复用 run_id，因此必须先移除上一轮的样本、指标、轨迹和报告；
        # 否则详情页和对比分析会把同一批结果计算多次。
        self._remove_generated_reports(run_id)
        self.run_repository.clear_results(run_id)
        run.retry_count = (run.retry_count or 0) + 1
        run.status = "queued"
        run.progress = 0
        run.current_sample_id = None
        run.started_at = None
        run.ended_at = None
        run.summary = "已重新排队，等待执行"
        run.error_message = None
        return self.run_repository.update(run)

    def cancel_run(self, run_id: int) -> EvaluationRun | None:
        run = self.run_repository.get_by_id(run_id)
        if run is None or run.status not in {"queued", "running", "paused"}:
            return None
        run.status = "cancelled"
        return self.run_repository.update(run)

    def list_sample_results(self, run_id: int):
        return self.run_repository.list_sample_results(run_id)

    def create_sample_result(self, payload: SampleResultCreate) -> EvaluationSampleResult:
        sample_result = EvaluationSampleResult(
            run_id=payload.run_id,
            sample_id=payload.sample_id,
            status=payload.status,
            input_snapshot=payload.input_snapshot,
            output_snapshot=payload.output_snapshot,
            score_summary=payload.score_summary,
            error_message=payload.error_message,
            started_at=payload.started_at,
            ended_at=payload.ended_at,
        )
        return self.run_repository.create_sample_result(sample_result)

    def _remove_generated_reports(self, run_id: int) -> None:
        output_dir = Path(settings.report_output_dir).expanduser().resolve()
        for raw_path in self.run_repository.list_report_paths(run_id):
            path = Path(raw_path).expanduser().resolve()
            if output_dir in path.parents and path.is_file():
                try:
                    path.unlink()
                except OSError:
                    # 文件可能正被下载；DB 记录仍需清理，孤立文件可由运维回收。
                    pass
