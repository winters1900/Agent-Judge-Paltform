from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict


class ReportCreate(BaseModel):
    run_id: int
    report_title: str
    report_summary: str | None = None
    report_path: str | None = None
    report_format: str


class ReportExportRequest(BaseModel):
    report_format: Literal["json", "csv", "pdf"] = "pdf"


class ReportResponse(ReportCreate):
    model_config = ConfigDict(from_attributes=True)

    id: int
    created_at: datetime
    updated_at: datetime
