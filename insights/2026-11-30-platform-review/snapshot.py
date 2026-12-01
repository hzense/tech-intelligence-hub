"""Summarize a tracked HZense revision and its public reader pages. Python 3, no credentials."""
import argparse
import collections
import gzip
import json
import re
import subprocess
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import PurePosixPath
from urllib.parse import urljoin, urlparse
from urllib.request import Request, urlopen


def inventory(ref):
    def git(*args):
        return subprocess.check_output(["git", *args])

    files = git("ls-tree", "-r", "-z", "--name-only", ref).decode().split("\0")[:-1]
    app = [p for p in files if p.startswith("apps/web/app/")]
    migrations = [p for p in files if re.fullmatch(r"db/migrations/\d{4}_.+\.sql", p)]
    code = []
    tests = []
    for path in files:
        p = PurePosixPath(path)
        if not path.startswith(("apps/web/", "packages/")) or p.suffix not in {
            ".ts", ".tsx", ".mjs", ".js", ".mts", ".cjs", ".py"
        }:
            continue
        if "test" in p.parts or "tests" in p.parts or ".test." in p.name or ".spec." in p.name:
            tests.append(path)
        elif not p.name.endswith((".d.ts", ".d.mts", ".d.cts")) and any(d in p.parts for d in (
            "app", "components", "lib", "workers", "workflows", "src"
        )):
            code.append(path)
    def code_lines(paths):
        request = "".join(f"{ref}:{path}\n" for path in paths).encode()
        objects = subprocess.check_output(["git", "cat-file", "--batch"], input=request)
        offset = 0
        total = 0
        for _ in paths:
            header_end = objects.index(b"\n", offset)
            start = header_end + 1
            size = int(objects[offset:header_end].split()[-1])
            blob = objects[start:start + size]
            total += blob.count(b"\n") + int(bool(blob) and not blob.endswith(b"\n"))
            offset = start + size + 1
        return total
    return {
        "commit": git("rev-parse", ref).decode().strip(),
        "tracked_files": len(files),
        "public_page_files": sum(p.endswith("/page.tsx") and "/admin/" not in p for p in app),
        "admin_page_files": sum(p.endswith("/page.tsx") and "/admin/" in p for p in app),
        "route_handlers": sum(p.endswith("/route.ts") for p in app),
        "numbered_sql_migrations": len(migrations),
        "latest_migration_file": sorted(migrations)[-1],
        "application_implementation_files": len(code),
        "application_test_files": len(tests),
        "application_implementation_lines": code_lines(code),
        "application_test_lines": code_lines(tests),
    }


class Node:
    def __init__(self, tag, attrs):
        self.tag, self.attrs, self.children = tag, dict(attrs), []

    def text(self):
        if self.tag in {"script", "style"}:
            return ""
        return "".join(x if isinstance(x, str) else x.text() for x in self.children)

    def walk(self, tag):
        for child in self.children:
            if isinstance(child, Node):
                if child.tag == tag:
                    yield child
                yield from child.walk(tag)


class Document(HTMLParser):
    void = set("area base br col embed hr img input link meta param source track wbr".split())

    def __init__(self):
        super().__init__()
        self.root = Node("", [])
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs)
        self.stack[-1].children.append(node)
        if tag not in self.void:
            self.stack.append(node)

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def inspect_page(url):
    req = Request(url, headers={"User-Agent": "HZense-public-product-review/1", "Accept-Encoding": "gzip"})
    with urlopen(req, timeout=30) as response:
        wire = response.read()
        html = gzip.decompress(wire) if response.headers.get("Content-Encoding") == "gzip" else wire
        doc = Document()
        doc.feed(html.decode("utf-8"))
        main = next(doc.root.walk("main"))
        meta = {"status": response.status, "path": urlparse(response.geturl()).path,
                "html_bytes_uncompressed": len(html), "h1": next(main.walk("h1")).text()}
        return meta, main


def public_snapshot():
    base = "https://hzense.com"
    snapshots = {}
    for key, path in [("radar", "/"), ("signals", "/signals"), ("topics", "/topics"),
                      ("resources", "/resources"), ("search", "/search?q=OpenAI")]:
        meta, main = inspect_page(base + path)
        snapshots[key] = meta
        body = main.text()
        links = list(main.walk("a"))
        if key == "radar":
            meta["captions"] = re.findall(r"近\s*\d+\s*日\s*·\s*\d+\s*条信号|累计\s*\d+\s*条|显示全部热点（\d+）", body)
        if key == "signals":
            articles = list(main.walk("article"))
            dates = [next(a.walk("time")).attrs["datetime"][:10] for a in articles]
            texts = [a.text() for a in articles]
            primary = collections.Counter()
            for a in articles:
                for span in a.walk("span"):
                    m = re.fullmatch(r"(\d+) 项公开来源", span.text())
                    if m:
                        primary[int(m[1])] += 1
                        break
            meta.update(cards=len(articles), source_counts=dict(sorted(primary.items())),
                        zero_sources=sum("未提供公开来源链接" in t for t in texts),
                        shows_person=sum("人物：" in t for t in texts),
                        shows_org=sum("组织：" in t for t in texts),
                        person_links=sum(any(n.attrs.get("href","").startswith("/persons/") for n in a.walk("a")) for a in articles),
                        org_links=sum(any(n.attrs.get("href","").startswith("/resources/") for n in a.walk("a")) for a in articles),
                        newest_signal_date=max(dates, default=None), oldest_signal_date=min(dates, default=None),
                        by_date=dict(sorted(collections.Counter(dates).items(), reverse=True)[:10]))
            missing = [next(next(a.walk("h3")).walk("a")).attrs["href"]
                       for a in articles if "未提供公开来源链接" in a.text()]
            meta["cards_without_public_source_link"] = missing
            if articles:
                detail = next(articles[0].walk("h3"))
                href = next(detail.walk("a")).attrs["href"]
                snapshots["signal_detail"], _ = inspect_page(urljoin(base, href))
        if key == "topics":
            tracked = [a for a in links if re.fullmatch(r"/topics/[^/?#]+", a.attrs.get("href", "")) and "条关联信号" in a.text()]
            counts = [int(re.search(r"(\d+) 份报告", a.text())[1]) for a in tracked]
            reports = {a.attrs.get("href", "") for a in links
                       if re.match(r"^/(insights/[^/?#]+|topics/[^/?#]+/editions/[^/?#]+)$", a.attrs.get("href", ""))}
            meta.update(tracked_topics=len(tracked), tracked_without_report=counts.count(0),
                        lead_topics=[{"title": next(a.walk("h3")).text(),
                                      "signal_count": int(re.search(r"(\d+) 条关联信号", a.text())[1]),
                                      "report_count": counts[i]} for i, a in enumerate(tracked[:3])],
                        unique_report_links=len(reports),
                        edition_links=sum("/editions/" in href for href in reports))
        if key == "resources":
            meta["counts"] = [a.text() for a in links if a.attrs.get("href") in {"#organizations", "#people"}]
        if key == "search":
            meta["linked_results"] = len({a.attrs.get("href", "") for a in links if
                re.match(r"^/(?:resources|persons|signals|insights|topics)/[^?#]+$", a.attrs.get("href", ""))})
    return snapshots


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ref", default="HEAD")
    parser.add_argument("--live", action="store_true", help="Also request the public reader pages")
    args = parser.parse_args()
    result = {"observed_utc": datetime.now(timezone.utc).isoformat(), "repo": inventory(args.ref)}
    if args.live:
        result["public"] = public_snapshot()
    print(json.dumps(result, ensure_ascii=False, indent=2))
