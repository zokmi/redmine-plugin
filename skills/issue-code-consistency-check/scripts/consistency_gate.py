"""Select a consistency skill and enforce the Redmine write gate.

The BDD closeout flow can call these pure functions with the current issue,
repository, available skill metadata, and evidence status. No filesystem or
Redmine mutation is performed here.
"""
from __future__ import annotations

import re
from typing import Any


def select_skill(context: dict[str, Any]) -> dict[str, Any]:
    """Choose the best available read-only consistency skill."""
    if not context.get("needsCodeConsistency", False):
        return {"status": "UNAVAILABLE", "skill": None}

    issue_system = str(context.get("issueSystem", "")).lower()
    ranked: list[tuple[int, str]] = []
    for candidate in context.get("availableSkills", []):
        name = str(candidate.get("name", ""))
        description = str(candidate.get("description", "")).lower()
        haystack = f"{name.lower()} {description}"
        score = 0
        if "consistency" in haystack or "一致" in haystack:
            score += 40
        if "issue" in haystack and ("git" in haystack or "程式" in haystack or "code" in haystack):
            score += 30
        if issue_system == "redmine" and name == "issue-code-consistency-check":
            score += 100
        if score:
            ranked.append((score, name))

    if not ranked:
        return {"status": "UNAVAILABLE", "skill": None}
    _, selected = max(ranked, key=lambda item: (item[0], item[1]))
    return {"status": "SELECTED", "skill": selected}


def can_update_redmine(evidence: dict[str, Any]) -> bool:
    """Require a complete final review and matching journal readback."""
    bdd = evidence.get("bdd")
    review = evidence.get("draftReview")
    readback = evidence.get("readback")
    screenshots = evidence.get("screenshots")
    if not all(isinstance(item, dict) for item in (bdd, review, readback, screenshots)):
        return False
    return (
        review.get("status") == "PASS" and review.get("phase") == "send"
        and review.get("kind") == "final" and review.get("closeable") is True
        and readback.get("status") == "PASS"
        and type(readback.get("journal_id")) is int and readback["journal_id"] > 0
        and all(isinstance(review.get(k), str) and re.fullmatch("[a-f0-9]{64}", review[k])
                for k in ("review_key", "requestDigest"))
        and review["review_key"] == readback.get("review_key")
        and review["requestDigest"] == readback.get("request_sha256")
        and evidence.get("consistency") == "PASS"
        and type(bdd.get("passed")) is int and bdd["passed"] > 0
        and all(type(bdd.get(k)) is int and bdd[k] == 0 for k in ("failed", "blocked", "notRun"))
        and screenshots.get("allMasked") is True
        and screenshots.get("attachmentsVerified") is True
    )
