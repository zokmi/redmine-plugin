"""SKILL.md 與 references/ 的一致性，以及 frontmatter 的合法性。"""
from __future__ import annotations

import re

import pytest

from tests.conftest import GUIDE_PATHS, REFERENCES, SKILL_ROOT

#: skill 的路由指示檔。
SKILL_MD = SKILL_ROOT / "SKILL.md"
PLUGIN_ROOT = SKILL_ROOT.parents[1]
CONSISTENCY_SKILL_MD = PLUGIN_ROOT / "skills" / "issue-code-consistency-check" / "SKILL.md"
CONSISTENCY_REPORT = PLUGIN_ROOT / "skills" / "issue-code-consistency-check" / "references" / "report-example.md"
BDD_NOTE = PLUGIN_ROOT / "skills" / "redmine-issue-writing" / "references" / "bdd-verification-note.md"

#: 落點的四組字面值。與 server 指示詞用同一組寫法，讓兩邊可互相比對；
#: 省略 stage 的 change／feature 沒有 "+" 形式，改由路徑測試涵蓋。
LANDING_PAIRS = ("bug+report", "bug+diagnose", "change+assess", "feature+assess")


def frontmatter() -> dict[str, str]:
    """解析 SKILL.md 開頭的 YAML frontmatter。

    只支援 `key: value` 的單層扁平格式——skill 的 frontmatter 只有 name 與
    description 兩個純量欄位，不為此引入 YAML 相依。

    回傳:
        欄位名 → 值（已去除頭尾空白與包夾的引號）。
    """
    text = SKILL_MD.read_text(encoding="utf-8")
    match = re.match(r"^---\n(.*?)\n---\n", text, re.DOTALL)
    assert match, "SKILL.md 開頭必須是 --- 包夾的 frontmatter"
    fields: dict[str, str] = {}
    for line in match.group(1).splitlines():
        if not line.strip():
            continue
        key, _, value = line.partition(":")
        fields[key.strip()] = value.strip().strip("\"'")
    return fields


def test_frontmatter_有_name_與_description():
    # 這兩個欄位是 skill 被載入與被觸發的必要條件，缺任一個 skill 等於不存在。
    fields = frontmatter()

    assert fields.get("name") == "redmine-issue-writing"
    assert fields.get("description", "").strip(), "description 不可為空"


def test_description_含口語觸發詞():
    # description 是觸發的唯一依據。使用者不會說「取得 issue 格式指南」，
    # 他會說「幫我開一張單」。這些詞缺了，skill 就不會被載入。
    description = frontmatter()["description"]

    for word in ("開單", "臭蟲", "調整", "新需求", "Redmine"):
        assert word in description, f"description 缺少觸發詞「{word}」"


def test_SKILL_MD_提到的每個路徑都存在():
    # 文字指路寫錯不會有 KeyError，只會讓模型讀不到檔案而默默瞎寫。
    text = SKILL_MD.read_text(encoding="utf-8")
    mentioned = set(re.findall(r"references/([\w/-]+\.md)", text))

    assert mentioned, "SKILL.md 沒有提到任何 references/ 路徑"
    for rel in sorted(mentioned):
        assert (REFERENCES / rel).is_file(), f"SKILL.md 指向不存在的檔案 references/{rel}"


def test_references_底下的每個檔案都被_SKILL_MD_提到():
    # 反方向：新增了骨架卻忘了在 SKILL.md 加一列，模型永遠不會讀到它。
    text = SKILL_MD.read_text(encoding="utf-8")

    for rel in sorted(GUIDE_PATHS.values()):
        assert f"references/{rel}" in text, f"SKILL.md 的落點對照表漏了 references/{rel}"


@pytest.mark.parametrize("pair", LANDING_PAIRS)
def test_落點以逐項列舉呈現(pair: str):
    # 通則要模型自行推論「什麼算後段」，bug+report 就被誤判過一次。六組一律窮舉。
    text = SKILL_MD.read_text(encoding="utf-8")

    assert pair in text, f"SKILL.md 的落點列舉缺少 {pair}"


def test_交付規則要求標題與內文分開():
    # Redmine 的「主題」與「概述」是兩個欄位。混在一塊會逼使用者自己切。
    text = SKILL_MD.read_text(encoding="utf-8")

    assert "主題" in text and "概述" in text
    assert "分兩個圍欄區塊" in text
    assert "已授權直接寫入" in text


def test_明講沒有上傳能力():
    # 沒有 upload_attachment 可用。不講清楚，模型會自己寫 ![](檔名)，
    # 而那個檔名在 Redmine 上並不存在，圖片永遠是破的。
    text = SKILL_MD.read_text(encoding="utf-8")

    assert "upload_attachment" in text and "uploads" in text
    assert "需手動附檔" in text and "未完成上傳不宣稱完成" in text


def test_建子單使用_Redmine_父任務欄位():
    text = SKILL_MD.read_text(encoding="utf-8")
    link_rule = next(line for line in text.splitlines() if "parent_issue_id" in line)
    assert "子單" in link_rule and re.search(r"[主母]單|父任務", link_rule)
    assert any("子單" in line and "授權" in line for line in text.splitlines())


def test_路由表把資料評估導向負責交付的單的概述():
    text = SKILL_MD.read_text(encoding="utf-8")
    row = next(line for line in text.splitlines() if "| `feature+assess`" in line)
    assert "references/feature_request/assess.md" in row
    assert "概述" in row and re.search(r"[主母]單", row)
    assert re.search(r"承辦|負責|子單", row)


def test_一致性查核支援動態_skill_選擇與放行閘門():
    text = CONSISTENCY_SKILL_MD.read_text(encoding="utf-8")

    for marker in ("動態選擇", "issue 系統", "repo 路徑", "可用 skill", "UNAVAILABLE", "只有 `PASS`"):
        assert marker in text, f"一致性 skill 缺少動態選擇契約：{marker}"


def test_BDD_回寫閘門可從主文件按需取得():
    text = CONSISTENCY_SKILL_MD.read_text(encoding="utf-8")
    ref = "references/bdd-write-gate.md"
    assert f"({ref})" in text
    gate = (CONSISTENCY_SKILL_MD.parent / ref).read_text(encoding="utf-8")
    for marker in ("verification.json", "select_skill(context)", "can_update_redmine(evidence)", "審核子代理必須唯讀"):
        assert marker in gate and marker not in text
    for status in ("PASS", "FAIL", "UNVERIFIED", "UNAVAILABLE"):
        assert status in text and status in gate


def test_一致性報告要求逐項證據與檔案行號_commit():
    text = CONSISTENCY_REPORT.read_text(encoding="utf-8")

    for marker in ("需求條目", "檔案:行號", "commit", "正向", "反向"):
        assert marker in text, f"一致性報告範例缺少：{marker}"


def test_BDD_Redmine_註記模板逐條回覆並保留補充區塊():
    text = BDD_NOTE.read_text(encoding="utf-8")
    example = re.search(r"^```markdown\n(## 修正結果\n.*?)^```$", text, re.MULTILINE | re.DOTALL)
    assert example, "缺少以修正結果開頭的註記範本"
    template = example.group(1)

    headings = re.findall(r"^### (.+)$", template, re.MULTILINE)
    assert [heading.split("：", 1)[0] for heading in headings] == ["修正項目 1", "修正項目 2", "其他資訊補充"]
    for marker in ("受測版本：", "已修正", "已確認維持", "部分驗證", "未通過", "圖片 1", "圖片 2", "截圖不適用"):
        assert marker in template, f"BDD 註記模板缺少：{marker}"
    for field in ("未驗證", "待確認", "圖片說明", "上線注意"):
        assert f"- {field}：" in template
    assert "<upload_attachment 回傳的 markdown 原樣>" in template.splitlines()
    assert "同圖片 N" in text
    for technical in ("驗證情境：", "驗證版本：", "根因："):
        assert technical not in template, f"驗收結果不應包含技術欄位：{technical}"
