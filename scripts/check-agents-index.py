#!/usr/bin/env python3
"""Check agent guide links, task routing and system map coverage."""

from collections import Counter
import html
from pathlib import Path
import re
import sys
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "AGENTS.md"
GUIDE_DIR = ROOT / "docs/agent-guide"
RULES = GUIDE_DIR / "index-rules.md"
SYSTEM_MAP = GUIDE_DIR / "system-map.md"
VIEW_DIR = GUIDE_DIR / "views"
TABLES = {"Knowledge", "SDLC processes"}
COLUMNS = ["Who", "Where", "What", "When"]
LINK = re.compile(r"\[([^\[\]\n]+)\]\(([^\s()]+)\)")
HEADING = re.compile(r"^#{1,6}\s+(.+?)\s*#*\s*$")


def markdown_lines(path):
    """Yield numbered Markdown lines outside fenced code blocks."""
    fence = None
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if fence is not None:
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence) and not marker[2].strip():
                fence = None
        elif marker:
            fence = marker[1]
        else:
            yield number, line


def anchors(path):
    """Return GitHub-style heading IDs used by the linked Markdown guides."""
    ids = set()
    for _, line in markdown_lines(path):
        match = HEADING.match(line)
        if not match:
            continue
        heading = html.unescape(re.sub(r"<[^>]*>", "", match[1]))
        heading = LINK.sub(r"\1", heading)
        slug = re.sub(r"[^\w -]", "", heading.lower()).replace(" ", "-")
        candidate = slug
        duplicate = 0
        while candidate in ids:
            duplicate += 1
            candidate = f"{slug}-{duplicate}"
        ids.add(candidate)
    return ids


def resolve_link(source, destination):
    target = urlsplit(destination)
    if target.scheme or target.netloc or target.path.startswith("/"):
        raise ValueError(f"expected a repository-relative link: {destination}")
    path = (source.parent / unquote(target.path)).resolve() if target.path else source
    if not path.is_relative_to(ROOT) or not path.exists():
        raise ValueError(f"missing repository target: {destination}")
    if target.fragment and (path.suffix != ".md" or unquote(target.fragment) not in anchors(path)):
        raise ValueError(f"missing heading anchor: {destination}")
    return path


def table_cells(line):
    return [cell.strip() for cell in line.strip("|").split("|")]


def main():
    errors = []
    link_count = 0
    views = sorted(VIEW_DIR.glob("*.md"))
    guide_docs = [INDEX, *sorted(GUIDE_DIR.glob("*.md")), *views]
    map_links = Counter()
    for source in guide_docs:
        for number, line in markdown_lines(source):
            for _, destination in LINK.findall(line):
                link_count += 1
                try:
                    path = resolve_link(source, destination)
                except ValueError as error:
                    errors.append(f"{source.relative_to(ROOT)}:{number}: {error}")
                else:
                    if source == SYSTEM_MAP and path in views:
                        map_links[path] += 1

    for view in views:
        if map_links[view] != 1:
            errors.append(f"{view.relative_to(ROOT)}: expected one system map entry, found {map_links[view]}")

    vocabulary = set(re.findall(r"(?m)^\| `([a-z0-9-]+)` \|", RULES.read_text(encoding="utf-8")))
    counts = Counter()
    personas = set()
    table_headers = set()
    record_count = 0
    section = None

    for number, line in markdown_lines(INDEX):
        if line.startswith("## "):
            section = line[3:]
        if section not in TABLES or not line.startswith("|"):
            continue
        cells = table_cells(line)
        if cells == COLUMNS:
            table_headers.add(section)
            continue
        if all(re.fullmatch(r":?-{3,}:?", cell) for cell in cells):
            continue
        if len(cells) != len(COLUMNS) or not all(cells):
            errors.append(f"AGENTS.md:{number}: expected four nonempty record fields")
            continue

        record_count += 1
        who, where, what, when = cells
        if who in personas:
            errors.append(f"AGENTS.md:{number}: duplicate Who field: {who}")
        personas.add(who)
        link = LINK.fullmatch(where)
        if not link:
            errors.append(f"AGENTS.md:{number}: Where must be one inline Markdown link")
        else:
            try:
                path = resolve_link(INDEX, link[2])
            except ValueError:
                pass  # The link pass reports the bad destination.
            else:
                first_line = path.read_text(encoding="utf-8").partition("\n")[0] if path.is_file() else ""
                if first_line != "# " + link[1]:
                    errors.append(f"AGENTS.md:{number}: Where label must match the target title")

        capabilities = [word.strip() for word in what.split(",")]
        if len(capabilities) > 6 or not all(capabilities):
            errors.append(f"AGENTS.md:{number}: What must contain one to six capabilities")

        tags = [tag.strip() for tag in when.split(",")]
        if len(tags) != len(set(tags)):
            errors.append(f"AGENTS.md:{number}: duplicate When tag")
        for tag in set(tags):
            if tag not in vocabulary:
                errors.append(f"AGENTS.md:{number}: unknown When tag: {tag!r}")
            counts[tag] += 1

    for section in sorted(TABLES - table_headers):
        errors.append(f"AGENTS.md: missing routing table header in {section}")
    for tag in sorted(vocabulary):
        if counts[tag] < 2:
            errors.append(f"When tag {tag!r} occurs on {counts[tag]} records, expected at least 2")

    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Checked {record_count} routing records, {link_count} links, {len(vocabulary)} tags and {len(views)} views.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
