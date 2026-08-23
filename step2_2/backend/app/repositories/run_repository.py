from __future__ import annotations

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.models.metric import MetricResult
from app.models.report import EvaluationReport
from app.models.run import EvaluationRun, EvaluationSampleResult
from app.models.trace import EvaluationTrace, ToolCallLog
from app.repositories.base import BaseRepository


class RunRepository(BaseRepository):
    def __init__(self, session: Session) -> None:
        super().__init__(session)

    def create(self, run: EvaluationRun) -> EvaluationRun:
        self.session.add(run)
        self.session.commit()
        self.session.refresh(run)
        return run

    def list(self, task_id: int | None = None, status: str | None = None) -> list[EvaluationRun]:
        stmt = select(EvaluationRun)
        if task_id is not None:
            stmt = stmt.where(EvaluationRun.task_id == task_id)
        if status:
            stmt = stmt.where(EvaluationRun.status == status)
        return list(self.session.scalars(stmt.order_by(EvaluationRun.id.desc())).all())

    def get_by_id(self, run_id: int) -> EvaluationRun | None:
        return self.session.get(EvaluationRun, run_id)

    def update(self, run: EvaluationRun) -> EvaluationRun:
        self.session.add(run)
        self.session.commit()
        self.session.refresh(run)
        return run

    def delete(self, run: EvaluationRun) -> None:
        self.clear_results(run.id)
        self.session.delete(run)
        self.session.commit()

    def clear_results(self, run_id: int) -> None:
        """清理一次运行产生的全部派生数据，供安全重试和删除使用。"""
        for model in (
            EvaluationSampleResult,
            MetricResult,
            EvaluationTrace,
            ToolCallLog,
            EvaluationReport,
        ):
            self.session.execute(delete(model).where(model.run_id == run_id))
        self.session.commit()

    def list_report_paths(self, run_id: int) -> list[str]:
        stmt = select(EvaluationReport.report_path).where(
            EvaluationReport.run_id == run_id,
            EvaluationReport.report_path.is_not(None),
        )
        return [path for path in self.session.scalars(stmt).all() if path]

    def create_sample_result(self, sample_result: EvaluationSampleResult) -> EvaluationSampleResult:
        self.session.add(sample_result)
        self.session.commit()
        self.session.refresh(sample_result)
        return sample_result

    def list_sample_results(self, run_id: int) -> list[EvaluationSampleResult]:
        stmt = select(EvaluationSampleResult).where(EvaluationSampleResult.run_id == run_id)
        return list(self.session.scalars(stmt).all())
