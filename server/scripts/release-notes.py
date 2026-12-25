"""从 RELEASE_NOTES.md 里取出一个版本的说明，加上末尾的「下载哪个」「第一次用」。用法：release-notes.py <文件> <版本号>"""
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
secs = [s.strip() for s in re.split(r"(?m)^(?=## )", text) if s.startswith("## ")]
ver = sys.argv[2]
mine = [s for s in secs if s.split("\n", 1)[0] in (f"## 本版新增（{ver}）", f"## {ver}")]
if not mine:
    sys.exit(f"RELEASE_NOTES.md 里没有 {ver} 的说明")
sys.stdout.reconfigure(encoding="utf-8")
print("\n\n".join(mine[:1] + [s for s in secs if s.startswith(("## 下载哪个", "## 第一次用"))]))
