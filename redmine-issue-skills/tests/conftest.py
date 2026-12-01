"""測試共用：把 references/ 底下的六份骨架讀進來。"""
from __future__ import annotations

import re
from pathlib import Path

# 兩個客戶端都分發這份技能；相容副本另由 test_canonical_sync 驗證。
SKILL_ROOT = Path(__file__).resolve().parents[2] / "skills" / "redmine-issue-writing"
REFERENCES = SKILL_ROOT / "references"

#: (kind, stage) → 相對於 references/ 的路徑。
#: 這份對照表與 SKILL.md 的落點對照表是同一份事實的兩種寫法，兩者的一致性
#: 由 test_skill_md.py 雙向驗證（Task 2）。
GUIDE_PATHS: dict[tuple[str, str | None], str] = {
    ("bug", "report"): "bug_report/report.md",
    ("bug", "diagnose"): "bug_report/diagnose.md",
    ("change", None): "change_request/change.md",
    ("change", "assess"): "change_request/assess.md",
    ("feature", None): "feature_request/feature.md",
    ("feature", "assess"): "feature_request/assess.md",
}


def guide(kind: str, stage: str | None = None, *, with_details: bool = True) -> str:
    """讀分發骨架；需要展開說明時，只跟隨骨架實際引用的同目錄 details。"""
    path = REFERENCES / GUIDE_PATHS[(kind, stage)]
    text = path.read_text(encoding="utf-8")
    if with_details:
        links = re.findall(r"(?:`|\]\()([\w-]+-details\.md)(?:`|\))", text)
        for name in dict.fromkeys(links):
            text += "\n" + path.with_name(name).read_text(encoding="utf-8")
    return text
