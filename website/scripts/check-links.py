"""Check the rendered, indexable website and its release links without network access."""

import json
import os
import struct
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

website = Path(__file__).resolve().parents[1]
dist = website / "dist"
origin = (website / "origin.txt").read_text().strip()
catalog_file = Path(os.environ.get("RSHELL_SITE_CATALOG", website / "tests/fixtures/catalog.json"))
catalogs = json.loads(catalog_file.read_text())


class Page(HTMLParser):
    def __init__(self, file):
        super().__init__()
        self.file = file
        self.route = "/" + file.relative_to(dist).as_posix().removesuffix("index.html")
        self.links = []
        self.ids = set()
        self.canonical = []
        self.alternates = {}
        self.meta = {}
        self.entities = {}
        self.title = ""
        self.lang = ""
        self.capture = None
        self.chunks = []
        self.feed(file.read_text())
        self.close()

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if attrs.get("id"):
            self.ids.add(attrs["id"])
        self.links.extend(attrs[key] for key in ("href", "src") if attrs.get(key))
        if tag == "html":
            self.lang = attrs.get("lang", "")
        elif tag == "meta":
            self.meta[attrs.get("property") or attrs.get("name")] = attrs.get("content", "")
        elif tag == "link" and attrs.get("rel") == "canonical":
            self.canonical.append(attrs["href"])
        elif tag == "link" and attrs.get("hreflang") and attrs.get("rel") == "alternate":
            language = attrs["hreflang"]
            assert language not in self.alternates, (self.route, language)
            self.alternates[language] = attrs["href"]
        elif tag == "title" or (tag == "script" and attrs.get("type") == "application/ld+json"):
            self.capture = tag
            self.chunks = []

    def handle_data(self, data):
        if self.capture:
            self.chunks.append(data)

    def handle_endtag(self, tag):
        if tag != self.capture:
            return
        value = "".join(self.chunks)
        if tag == "title":
            self.title = value.strip()
        else:
            graph = json.loads(value)
            for node in graph.get("@graph", [graph]):
                self.entities[node["@type"]] = node
        self.capture = None


def check_links(page, all_files):
    for raw in page.links:
        if raw.startswith(("#", "data:", "mailto:")):
            continue
        url = urlsplit(urljoin(origin + page.route, raw))
        if url.netloc != urlsplit(origin).netloc or url.path.startswith(("/releases/", "/updates/")):
            continue
        target = dist / unquote(url.path).lstrip("/")
        if target.is_dir():
            target = target / "index.html"
        assert target.is_file(), f"{page.route}: broken link {raw}"
        if url.fragment and target in all_files:
            assert unquote(url.fragment) in all_files[target].ids, f"{page.route}: broken fragment {raw}"


def check_sitemap(routes):
    namespace = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    index = ElementTree.parse(dist / "sitemap-index.xml")
    locations = []
    for node in index.findall("s:sitemap/s:loc", namespace):
        assert node.text.startswith(origin + "/"), node.text
        sitemap = ElementTree.parse(dist / node.text.removeprefix(origin + "/"))
        locations.extend(item.text for item in sitemap.findall("s:url/s:loc", namespace))
    assert sorted(locations) == sorted(origin + route for route in routes), "Sitemap and public pages differ"


def check_search_metadata(page):
    chinese = page.route.startswith("/zh/")
    english_url = origin + (page.route.removeprefix("/zh") if chinese else page.route)
    chinese_url = origin + "/zh" + english_url.removeprefix(origin)
    assert page.lang.lower() == ("zh-cn" if chinese else "en"), page.route
    assert page.canonical == [origin + page.route], (page.route, page.canonical)
    assert page.alternates == {"en": english_url, "zh-CN": chinese_url, "x-default": english_url}, page.route
    assert page.title and page.meta.get("description"), page.route
    assert "noindex" not in page.meta.get("robots", "").lower(), page.route


def check_product_page(page):
    meta = page.meta
    assert meta.get("og:url") == origin + page.route, page.route
    assert meta.get("og:title") == meta.get("twitter:title") == page.title, page.route
    assert meta.get("og:description") == meta.get("twitter:description") == meta["description"], page.route
    assert meta.get("twitter:card") == "summary_large_image", page.route
    image = meta["og:image"]
    assert image == meta["twitter:image"] and image.startswith(origin + "/"), page.route
    assert meta["og:image:alt"] == meta["twitter:image:alt"] and meta["og:image:alt"].strip(), page.route
    with (dist / image.removeprefix(origin + "/")).open("rb") as f:
        header = f.read(24)
    assert header[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack(">II", header[16:24]) == (1200, 630), image

    app = page.entities["SoftwareApplication"]
    downloads = ("/zh" if page.route.startswith("/zh/") else "") + "/download/"
    assert app["name"] == "R-Shell" and app["offers"]["price"] == 0, page.route
    assert app["offers"]["url"] == origin + downloads, page.route
    assert set(app["operatingSystem"]) == {"macOS", "Windows", "Linux"}, page.route
    assert app["license"] in page.links, page.route
    if page.route != downloads:
        assert page.entities["WebSite"]["url"] == origin + "/", page.route
        return
    assert app.get("softwareVersion") == catalogs["stable"]["version"], page.route
    for release in catalogs.values():
        if not release:
            continue
        for asset in release["installers"]:
            filename = "v" + release["version"] + "/" + asset["name"]
            assert "/releases/" + filename in page.links, (page.route, filename)
            assert "https://github.com/GOODBOY008/r-shell/releases/download/" + filename in page.links, filename


all_files = {file: Page(file) for file in dist.rglob("*.html")}
pages = {p.route: p for p in all_files.values() if p.file.name == "index.html"}
assert len(pages) >= 24 and (dist / "pagefind/pagefind.js").is_file()
for page in all_files.values():
    check_links(page, all_files)
for page in pages.values():
    check_search_metadata(page)
    if page.route in {"/", "/zh/", "/download/", "/zh/download/"}:
        check_product_page(page)
assert {p.route for p in pages.values() if not p.route.startswith("/zh/")} == {
    r.removeprefix("/zh") for r in pages if r.startswith("/zh/")
}, "Missing translated routes"
check_sitemap(pages)
robots = RobotFileParser()
rules = (dist / "robots.txt").read_text().splitlines()
robots.parse(rules)
assert robots.site_maps() == [origin + "/sitemap-index.xml"]
assert "Content-Signal: search=yes, ai-input=yes, ai-train=yes" in rules
for agent in ("Googlebot", "Google-Extended", "OAI-SearchBot", "GPTBot", "OtherBot"):
    assert all(robots.can_fetch(agent, origin + route) for route in pages), agent
    assert not robots.can_fetch(agent, origin + "/updates/latest.json"), agent
    assert not robots.can_fetch(agent, origin + "/releases/v1.0.0/installer"), agent
verification_files = list((website / "public").glob("google*.html"))
assert verification_files, "Missing Google ownership file"
for file in verification_files:
    assert (dist / file.name).read_bytes() == file.read_bytes() and file.read_text().strip() == (
        "google-site-verification: " + file.name
    ), file.name
print(f"Validated {len(pages)} indexable pages, bilingual metadata, sitemap, crawl rules, verification and release links.")
