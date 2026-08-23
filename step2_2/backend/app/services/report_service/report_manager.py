import csv
import json
from pathlib import Path
from uuid import uuid4

from app.core.config import settings
from app.models.report import EvaluationReport
from app.repositories.report_repository import ReportRepository
from app.repositories.run_repository import RunRepository
from app.schemas.report import ReportCreate


class ReportManager:
    def __init__(self, report_repository: ReportRepository, run_repository: RunRepository) -> None:
        self.report_repository = report_repository
        self.run_repository = run_repository

    def list_reports(self, run_id: int):
        return self.report_repository.list_by_run_id(run_id)

    def get_report(self, report_id: int):
        return self.report_repository.get_by_id(report_id)

    def create_report(self, payload: ReportCreate) -> EvaluationReport:
        report = EvaluationReport(
            run_id=payload.run_id,
            report_title=payload.report_title,
            report_summary=payload.report_summary,
            report_path=payload.report_path,
            report_format=payload.report_format,
        )
        return self.report_repository.create(report)

    def export_report(self, run_id: int, report_format: str = "pdf") -> EvaluationReport:
        run = self.run_repository.get_by_id(run_id)
        if run is None:
            raise LookupError("Run not found")
        report_format = report_format.lower()
        if report_format not in {"json", "csv", "pdf"}:
            raise ValueError(f"不支持的报告格式: {report_format}")
        sample_results = self.run_repository.list_sample_results(run_id)
        report_payload = {
            "run_id": run_id,
            "run_code": getattr(run, "run_code", None),
            "task_id": getattr(run, "task_id", None),
            "status": getattr(run, "status", None),
            "progress": float(getattr(run, "progress", 0) or 0),
            "summary": getattr(run, "summary", None),
            "sample_count": len(sample_results),
            "samples": [
                {
                    "sample_id": item.sample_id,
                    "status": item.status,
                    "score_summary": item.score_summary,
                    "error_message": item.error_message,
                }
                for item in sample_results
            ],
        }
        output_dir = Path(settings.report_output_dir).expanduser().resolve()
        output_dir.mkdir(parents=True, exist_ok=True)
        output_path = output_dir / f"run_{run_id}_{uuid4().hex[:8]}.{report_format}"
        if report_format == "json":
            output_path.write_text(
                json.dumps(report_payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        elif report_format == "csv":
            _write_csv(output_path, report_payload)
        else:
            _write_pdf(output_path, report_payload)
        report = EvaluationReport(
            run_id=run_id,
            report_title="通用 Agent 评测报告",
            report_summary=f"共 {len(sample_results)} 条样本结果",
            report_path=str(output_path),
            report_format=report_format,
        )
        return self.report_repository.create(report)


def _write_csv(path: Path, payload: dict) -> None:
    columns = [
        "run_id", "run_code", "task_id", "run_status", "sample_id",
        "sample_status", "score_summary", "error_message",
    ]
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        for sample in payload["samples"]:
            writer.writerow({
                "run_id": payload["run_id"],
                "run_code": payload["run_code"],
                "task_id": payload["task_id"],
                "run_status": payload["status"],
                "sample_id": sample["sample_id"],
                "sample_status": sample["status"],
                "score_summary": json.dumps(sample["score_summary"], ensure_ascii=False),
                "error_message": sample["error_message"] or "",
            })


def _pdf_escape(value: object) -> str:
    # 内置 Helvetica 只覆盖 Latin-1；非拉丁字符用可读的 Unicode 转义表示，
    # 从而无需额外系统字体也能生成跨平台有效 PDF。
    text = str(value).encode("ascii", "backslashreplace").decode("ascii")
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _write_pdf(path: Path, payload: dict) -> None:
    lines = [
        "Agent Evaluation Report",
        f"Run ID: {payload['run_id']}  Code: {payload['run_code']}",
        f"Task ID: {payload['task_id']}  Status: {payload['status']}",
        f"Progress: {payload['progress']}%  Samples: {payload['sample_count']}",
        f"Summary: {payload['summary'] or '-'}",
        "",
    ]
    for sample in payload["samples"]:
        scores = json.dumps(sample["score_summary"] or {}, ensure_ascii=True, sort_keys=True)
        error = sample["error_message"] or "-"
        lines.append(
            f"Sample {sample['sample_id']} [{sample['status']}] scores={scores} error={error}"
        )

    chunks = [lines[index:index + 46] for index in range(0, len(lines), 46)] or [[]]
    page_numbers = [4 + index * 2 for index in range(len(chunks))]
    objects: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Kids [{' '.join(f'{n} 0 R' for n in page_numbers)}] /Count {len(chunks)} >>".encode(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for page_no, chunk in zip(page_numbers, chunks):
        content_no = page_no + 1
        page = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {content_no} 0 R >>"
        ).encode()
        commands = ["BT", "/F1 9 Tf", "42 800 Td", "13 TL"]
        for line in chunk:
            commands.extend([f"({_pdf_escape(line)}) Tj", "T*"])
        commands.append("ET")
        stream = "\n".join(commands).encode("ascii")
        content = b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream"
        objects.extend([page, content])

    document = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(document))
        document.extend(f"{index} 0 obj\n".encode())
        document.extend(obj)
        document.extend(b"\nendobj\n")
    xref_offset = len(document)
    document.extend(f"xref\n0 {len(objects) + 1}\n".encode())
    document.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        document.extend(f"{offset:010d} 00000 n \n".encode())
    document.extend(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n".encode()
    )
    path.write_bytes(document)
