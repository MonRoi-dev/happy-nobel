from __future__ import annotations

import json
from pathlib import Path
import re
import sys
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlparse

import pytest
from scrapling.engines.toolbelt.custom import Response as ScraplingResponse

SCRAPER_DIR = Path(__file__).resolve().parent.parent
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
if str(SCRAPER_DIR) not in sys.path:
    sys.path.insert(0, str(SCRAPER_DIR))

import hh_parse  # noqa: E402
import hh_scraper  # noqa: E402


def _read_fixture(name: str) -> str:
    return (FIXTURES_DIR / name).read_text(encoding="utf-8")


def test_fixtures_exist_and_under_15kb() -> None:
    expected = [
        "search_sample.html",
        "vacancy_sample.html",
        "fallback_serp.html",
        "captcha_sample.html",
    ]
    for name in expected:
        path = FIXTURES_DIR / name
        assert path.is_file(), f"missing fixture {name}"
        assert path.stat().st_size < 15 * 1024, f"fixture {name} exceeds 15KB"


def test_extract_initial_state() -> None:
    search_state = hh_parse.extract_initial_state(_read_fixture("search_sample.html"))
    assert isinstance(search_state, dict)
    assert "vacancySearchResult" in search_state

    vac_state = hh_parse.extract_initial_state(_read_fixture("vacancy_sample.html"))
    assert isinstance(vac_state, dict)
    assert "vacancyView" in vac_state

    assert hh_parse.extract_initial_state(_read_fixture("fallback_serp.html")) is None
    assert hh_parse.extract_initial_state(_read_fixture("captcha_sample.html")) is None
    assert hh_parse.extract_initial_state('<template id="HH-Lux-InitialState">{bad json</template>') is None
    assert hh_parse.extract_initial_state('<template id="HH-Lux-InitialState">[1,2,3]</template>') is None


def test_strip_html_to_text() -> None:
    raw = (
        "<style>.x{color:red}</style><script>alert(1)</script>"
        "<p>Привет,&nbsp;<strong>R&amp;D</strong>!</p>"
        "<p>Строка 1<br/>Строка 2</p>"
        "<ul><li>Node.js</li><li>PostgreSQL</li></ul>"
    )
    cleaned = hh_parse.strip_html_to_text(raw)
    assert "alert(1)" not in cleaned
    assert "color:red" not in cleaned
    assert "Привет, R&D!" in cleaned
    assert "Строка 1\nСтрока 2" in cleaned
    assert "Node.js\nPostgreSQL" in cleaned
    assert hh_parse.strip_html_to_text("") == ""


def test_parse_search_html_primary_json() -> None:
    items = hh_parse.parse_search_html(_read_fixture("search_sample.html"))
    assert len(items) == 4

    by_id = {item["vacancyId"]: item for item in items}

    v1 = by_id["140232072"]
    assert v1["name"] == "Senior Backend-разработчик / Senior Backend-developer"
    assert v1["companyId"] == "9393023"
    assert v1["companyName"] == "Playerok"
    assert v1["employerRating"] == "4.7"
    assert v1["accredited"] is False
    assert v1["trusted"] is True
    assert v1["salaryFrom"] == 350000
    assert v1["salaryTo"] is None
    assert v1["currency"] == "RUR"
    assert v1["gross"] is False
    assert v1["experience"] == "between3And6"
    assert v1["workFormats"] == ["REMOTE"]
    assert v1["areaId"] == "1"
    assert v1["areaName"] == "Москва"
    assert v1["publishedAt"] == "2026-12-10T16:44:47.268+03:00"
    assert v1["responsesCount"] == 1659
    assert v1["recruiterOnline"] is False
    assert v1["hasTest"] is False
    assert v1["letterRequired"] is False
    assert v1["closed"] is False
    assert v1["url"] == "https://hh.ru/vacancy/140232072"

    v2 = by_id["140349703"]
    assert v2["salaryFrom"] is None
    assert v2["salaryTo"] is None
    assert v2["recruiterOnline"] is True
    assert v2["letterRequired"] is True

    v3 = by_id["139849148"]
    assert v3["salaryFrom"] == 170000
    assert v3["salaryTo"] == 270000
    assert v3["gross"] is False

    # responsesCount == 0 must NOT fall back to totalResponsesCount
    v4 = by_id["139280430"]
    assert v4["accredited"] is True
    assert v4["hasTest"] is True
    assert v4["responsesCount"] == 0
    assert v4["workFormats"] == ["ON_SITE", "HYBRID"]


def test_parse_search_html_edge_cases() -> None:
    payload = {
        "vacancySearchResult": {
            "vacancies": [
                {"name": "Missing ID"},
                {
                    "vacancyId": 999,
                    "name": "PerMode Salary",
                    "company": {"id": 42, "name": "TestCo", "trusted": True},
                    "compensation": {
                        "mode": "MONTH",
                        "perModeFrom": 120000,
                        "perModeTo": 180000,
                        "currencyCode": "RUR",
                        "gross": True,
                    },
                    "totalResponsesCount": 14,
                    "workFormats": ["REMOTE"],
                },
            ]
        }
    }
    html_doc = f'<template id="HH-Lux-InitialState">{json.dumps(payload)}</template>'
    items = hh_parse.parse_search_html(html_doc, base_url="https://spb.hh.ru/")
    assert len(items) == 1
    assert items[0]["vacancyId"] == "999"
    assert items[0]["salaryFrom"] == 120000
    assert items[0]["salaryTo"] == 180000
    assert items[0]["gross"] is True
    assert items[0]["responsesCount"] == 14
    assert items[0]["trusted"] is True
    assert items[0]["workFormats"] == ["REMOTE"]
    assert items[0]["url"] == "https://spb.hh.ru/vacancy/999"
    assert items[0]["publishedAt"]  # fallback UTC ISO present

    empty_doc = '<template id="HH-Lux-InitialState">{"vacancySearchResult":{"vacancies":[]}}</template>'
    assert hh_parse.parse_search_html(empty_doc) == []


def test_parse_search_html_css_fallback() -> None:
    items = hh_parse.parse_search_html(_read_fixture("fallback_serp.html"))
    assert len(items) == 2

    first, second = items
    assert first["vacancyId"] == "140232072"
    assert first["name"] == "Senior Backend-разработчик / Senior Backend-developer"
    assert first["companyId"] == "9393023"
    assert first["companyName"] == "Playerok"
    assert first["employerRating"] == "4.7"
    assert first["trusted"] is True
    assert first["salaryFrom"] == 350000
    assert first["salaryTo"] is None
    assert first["currency"] == "RUR"
    assert first["experience"] == "between3And6"
    assert first["workFormats"] == ["REMOTE"]
    assert first["areaName"] == "Москва"
    assert first["responsesCount"] is None
    assert first["publishedAt"]
    assert first["url"] == "https://hh.ru/vacancy/140232072"

    assert second["vacancyId"] == "139849148"
    assert second["salaryFrom"] == 170000
    assert second["salaryTo"] == 270000

    minimal_html = """
    <html><body>
      <div data-qa="vacancy-serp__vacancy">
        <a data-qa="serp-item__title" href="/vacancy/555666?from=search">Python Dev</a>
        <a data-qa="vacancy-serp__vacancy-employer" href="/employer/77">Minimal LLC</a>
        <span data-qa="vacancy-serp__vacancy-compensation">150 000 – 250 000 ₽ на руки</span>
      </div>
    </body></html>
    """
    minimal_items = hh_parse.parse_search_html(minimal_html)
    assert len(minimal_items) == 1
    assert minimal_items[0]["vacancyId"] == "555666"
    assert minimal_items[0]["companyName"] == "Minimal LLC"
    assert minimal_items[0]["salaryFrom"] == 150000
    assert minimal_items[0]["salaryTo"] == 250000
    assert minimal_items[0]["gross"] is False


def test_parse_vacancy_html_primary_and_fallback() -> None:
    vac_html = _read_fixture("vacancy_sample.html")
    parsed = hh_parse.parse_vacancy_html(vac_html, "140232072")
    assert parsed is not None
    assert parsed["vacancyId"] == "140232072"
    assert parsed["name"] == "Senior Backend-разработчик / Senior Backend-developer"
    assert parsed["companyName"] == "Playerok"
    assert "350000" in parsed["salaryText"]
    assert "RUR" in parsed["salaryText"]
    assert "<p>" in parsed["descriptionHtml"]
    assert "Playerok" in parsed["descriptionText"]
    assert "R&D" in parsed["descriptionText"]
    assert parsed["keySkills"] == ["Node.js", "nest.js"]
    assert parsed["archived"] is False
    assert parsed["hasTest"] is False
    assert parsed["letterRequired"] is False
    assert parsed["responsesCount"] == 1650
    assert parsed["url"] == "https://hh.ru/vacancy/140232072"

    # Strip HH-Lux-InitialState -> exercises CSS fallback
    vac_css_only = re.sub(
        r"<template[^>]*HH-Lux-InitialState[^>]*>.*?</template>",
        "",
        vac_html,
        flags=re.S,
    )
    fallback = hh_parse.parse_vacancy_html(vac_css_only, "140232072")
    assert fallback is not None
    assert fallback["vacancyId"] == "140232072"
    assert fallback["name"] == "Senior Backend-разработчик / Senior Backend-developer"
    assert fallback["companyName"] == "Playerok"
    assert "350" in fallback["salaryText"]
    assert "Playerok" in fallback["descriptionText"]
    assert fallback["keySkills"] == ["Node.js", "nest.js"]
    assert fallback["archived"] is False

    # Nested keySkill dict + archived=True
    nested_state = {
        "vacancyView": {
            "vacancyFull": {
                "vacancy": {
                    "vacancyId": 777,
                    "name": "Archived Role",
                    "description": "<p>Desc</p>",
                    "company": {"name": "OldCo"},
                    "keySkills": {"keySkill": [{"name": "Go"}, {"text": "Kafka"}]},
                    "userTestPresent": True,
                    "@responseLetterRequired": True,
                },
                "extraVacancyFields": {"archived": True, "totalResponsesCount": 0},
            }
        }
    }
    nested_html = f'<template id="HH-Lux-InitialState">{json.dumps(nested_state)}</template>'
    nested_parsed = hh_parse.parse_vacancy_html(nested_html, "777")
    assert nested_parsed is not None
    assert nested_parsed["keySkills"] == ["Go", "Kafka"]
    assert nested_parsed["archived"] is True
    assert nested_parsed["hasTest"] is True
    assert nested_parsed["letterRequired"] is True
    assert nested_parsed["responsesCount"] == 0

    # Archived CSS marker
    archived_css = """
    <html><body>
      <h1 data-qa="vacancy-title">Old Job</h1>
      <div data-qa="vacancy-description"><p>Closed</p></div>
      <div data-qa="vacancy-archive-description">Вакансия в архиве</div>
    </body></html>
    """
    archived_parsed = hh_parse.parse_vacancy_html(archived_css, "888")
    assert archived_parsed is not None
    assert archived_parsed["archived"] is True

    assert hh_parse.parse_vacancy_html("<html><body><p>Not a vacancy</p></body></html>", "1") is None


def test_detect_blocked() -> None:
    assert hh_parse.detect_blocked(403, "https://hh.ru/search/vacancy", "<html></html>") is not None
    assert hh_parse.detect_blocked(429, "https://hh.ru/search/vacancy", "<html></html>") is not None
    assert hh_parse.detect_blocked(200, "https://hh.ru/account/captcha?backurl=%2F", "<html></html>") is not None
    assert hh_parse.detect_blocked(200, "https://hh.ru/captcha", "<html></html>") is not None
    assert hh_parse.detect_blocked(200, "https://hh.ru/search/vacancy", _read_fixture("captcha_sample.html")) is not None

    for marker in ("hhcaptcha", "captcha-img", "recaptcha", "turnstile"):
        assert hh_parse.detect_blocked(200, "https://hh.ru/", f"<div class='{marker}'></div>") is not None

    # <form> + captcha without HH-Lux-InitialState => blocked
    assert (
        hh_parse.detect_blocked(200, "https://hh.ru/", "<form><input name='captcha'></form>")
        is not None
    )

    # Real HH search/vacancy pages contain <form> and "captcha" translation string inside HH-Lux-InitialState:
    # MUST NOT trigger false-positive block detection.
    assert hh_parse.detect_blocked(200, "https://hh.ru/search/vacancy", _read_fixture("search_sample.html")) is None
    assert hh_parse.detect_blocked(200, "https://hh.ru/vacancy/140232072", _read_fixture("vacancy_sample.html")) is None
    assert hh_parse.detect_blocked(200, "https://hh.ru/search/vacancy", _read_fixture("fallback_serp.html")) is None


class _FakeSession:
    def __init__(self, handler: Any, init_calls: list[dict[str, Any]]) -> None:
        self._handler = handler
        self._init_calls = init_calls

    def __enter__(self) -> _FakeSession:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        return None

    def get(self, url: str) -> Any:
        return self._handler(url)


def _patch_scraper(monkeypatch: pytest.MonkeyPatch, handler: Any) -> tuple[list[dict[str, Any]], list[float]]:
    init_calls: list[dict[str, Any]] = []
    sleeps: list[float] = []

    def fake_session_factory(**kwargs: Any) -> _FakeSession:
        init_calls.append(kwargs)
        return _FakeSession(handler, init_calls)

    monkeypatch.setattr(hh_scraper, "FetcherSession", fake_session_factory)
    monkeypatch.setattr(hh_scraper.time, "sleep", lambda sec: sleeps.append(sec))
    return init_calls, sleeps


def test_cli_search_caps_and_real_scrapling_response(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    search_html = _read_fixture("search_sample.html")
    requested_urls: list[str] = []

    def handler(url: str) -> ScraplingResponse:
        requested_urls.append(url)
        # Use a real ScraplingResponse (whose .text is "" and .body holds raw HTML)
        return ScraplingResponse(
            url=url,
            content=search_html,
            status=200,
            reason="OK",
            cookies={},
            headers={"content-type": "text/html; charset=utf-8"},
            request_headers={},
            _log=False,
        )

    init_calls, sleeps = _patch_scraper(monkeypatch, handler)

    code = hh_scraper.main(
        [
            "search",
            "--text",
            "Node.js",
            "--excluded",
            "1C, php",
            "--area",
            "1",
            "--schedule",
            "remote",
            "--salary",
            "250000",
            "--pages",
            "10",
            "--period",
            "99",
            "--min-delay",
            "2.0",
            "--max-delay",
            "2.0",
        ]
    )

    assert code == 0
    assert len(init_calls) == 1
    assert init_calls[0]["impersonate"] is None
    assert init_calls[0]["stealthy_headers"] is False
    assert init_calls[0]["retries"] == 1

    # --pages 10 clamped to 3; sleeps ONLY between requests (2 sleeps for 3 pages)
    assert len(requested_urls) == 3
    assert sleeps == [2.0, 2.0]

    for expected_page, req_url in enumerate(requested_urls):
        qs = parse_qs(urlparse(req_url).query)
        assert qs["text"] == ["Node.js"]
        assert qs["order_by"] == ["publication_time"]
        assert qs["search_period"] == ["30"]  # --period 99 clamped to 30
        assert qs["items_on_page"] == ["50"]
        assert qs["page"] == [str(expected_page)]
        assert qs["excluded_text"] == ["1C, php"]
        assert qs["area"] == ["1"]
        assert qs["schedule"] == ["remote"]
        assert qs["salary"] == ["250000"]

    out_lines = capsys.readouterr().out.strip().splitlines()
    assert len(out_lines) == 12  # 4 items * 3 pages
    first_obj = json.loads(out_lines[0])
    assert first_obj["vacancyId"] == "140232072"


def test_cli_vacancy_caps_ids_at_15(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    vac_html = _read_fixture("vacancy_sample.html")
    requested_urls: list[str] = []

    def handler(url: str) -> Any:
        requested_urls.append(url)
        return SimpleNamespace(status=200, url=url, text=vac_html)

    _init_calls, sleeps = _patch_scraper(monkeypatch, handler)

    raw_ids = ", ,101,102,101," + ",".join(str(i) for i in range(103, 125))
    code = hh_scraper.main(["vacancy", "--ids", raw_ids, "--min-delay", "1.0", "--max-delay", "1.0"])

    assert code == 0
    assert len(requested_urls) == 15
    assert len(sleeps) == 14
    assert requested_urls[0].endswith("/vacancy/101")
    assert requested_urls[-1].endswith("/vacancy/115")

    out_lines = capsys.readouterr().out.strip().splitlines()
    assert len(out_lines) == 15
    assert json.loads(out_lines[0])["name"] == "Senior Backend-разработчик / Senior Backend-developer"


@pytest.mark.parametrize(
    ("status", "resp_url", "body"),
    [
        (403, "https://hh.ru/search/vacancy", "Forbidden"),
        (429, "https://hh.ru/search/vacancy", "Too Many Requests"),
        (200, "https://hh.ru/account/captcha?backurl=%2F", "<html></html>"),
        (200, "https://hh.ru/search/vacancy", None),  # uses captcha_sample.html
    ],
)
def test_cli_blocked_exits_2_immediately_without_retry(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    status: int,
    resp_url: str,
    body: str | None,
) -> None:
    html_body = _read_fixture("captcha_sample.html") if body is None else body
    requested_urls: list[str] = []

    def handler(url: str) -> Any:
        requested_urls.append(url)
        return SimpleNamespace(status=status, url=resp_url, text=html_body)

    _init_calls, sleeps = _patch_scraper(monkeypatch, handler)
    code = hh_scraper.main(["search", "--text", "Python", "--pages", "3"])

    assert code == 2
    assert len(requested_urls) == 1
    assert sleeps == []
    assert capsys.readouterr().out == ""


def test_cli_invalid_args_exits_1_not_2() -> None:
    assert hh_scraper.main(["search"]) == 1
    assert hh_scraper.main(["vacancy", "--ids", " , , "]) == 1


def test_cli_vacancy_404_skip_and_midbatch_429_stops(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    vac_html = _read_fixture("vacancy_sample.html")
    requested_urls: list[str] = []

    def handler(url: str) -> Any:
        requested_urls.append(url)
        if url.endswith("/1"):
            return SimpleNamespace(status=404, url=url, text="Not Found")
        if url.endswith("/2"):
            return SimpleNamespace(status=200, url=url, text=vac_html)
        return SimpleNamespace(status=429, url=url, text="Rate limited")

    _init_calls, sleeps = _patch_scraper(monkeypatch, handler)
    code = hh_scraper.main(["vacancy", "--ids", "1,2,3,4", "--min-delay", "1.0", "--max-delay", "1.0"])

    assert code == 2
    assert len(requested_urls) == 3  # stopped immediately on id 3, never fetched id 4
    assert len(sleeps) == 2
    out_lines = capsys.readouterr().out.strip().splitlines()
    assert len(out_lines) == 1
    assert json.loads(out_lines[0])["vacancyId"] == "140232072"


def test_cli_search_empty_page_stops_and_clamps_min_pages(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    empty_html = '<template id="HH-Lux-InitialState">{"vacancySearchResult":{"vacancies":[]}}</template>'
    requested_urls: list[str] = []

    def handler(url: str) -> Any:
        requested_urls.append(url)
        return SimpleNamespace(status=200, url=url, text=empty_html)

    _init_calls, sleeps = _patch_scraper(monkeypatch, handler)
    code = hh_scraper.main(["search", "--text", "Rust", "--pages", "0", "--period", "0"])

    assert code == 0
    assert len(requested_urls) == 1
    assert sleeps == []
    qs = parse_qs(urlparse(requested_urls[0]).query)
    assert qs["search_period"] == ["1"]
    assert qs["page"] == ["0"]
    assert capsys.readouterr().out == ""


def test_cli_subprocess_entrypoint() -> None:
    import subprocess

    help_res = subprocess.run(
        [sys.executable, str(SCRAPER_DIR / "hh_scraper.py"), "--help"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert help_res.returncode == 0

    err_res = subprocess.run(
        [sys.executable, str(SCRAPER_DIR / "hh_scraper.py"), "search"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert err_res.returncode == 1


def test_build_search_url_preserves_multiword_excluded_phrases() -> None:
    url = hh_scraper.build_search_url(
        "https://hh.ru",
        text="Node.js",
        page=0,
        period=3,
        excluded=" Junior Developer , 1C ,  QA Lead , ",
    )
    qs = parse_qs(urlparse(url).query)
    assert qs["excluded_text"] == ["Junior Developer, 1C, QA Lead"]


