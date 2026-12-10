#!/usr/bin/env python3
"""Safe, plain-HTTP HeadHunter (hh.ru) scraper CLI built on Scrapling FetcherSession.

Outputs one compact JSON object per line to stdout; all logs go to stderr.
Exit codes:
  0 - success
  1 - fatal error or invalid CLI arguments
  2 - blocked / rate-limited / CAPTCHA detected (stops immediately without retrying)
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import random
import sys
import time
from typing import Any, NoReturn, Optional, Sequence
from urllib.parse import quote, urlencode

from scrapling.fetchers import FetcherSession

try:
    from hh_parse import (
        BlockedError,
        detect_blocked,
        parse_search_html,
        parse_vacancy_html,
    )
except ImportError:  # pragma: no cover
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from hh_parse import (
        BlockedError,
        detect_blocked,
        parse_search_html,
        parse_vacancy_html,
    )


DEFAULT_BASE_URL = "https://hh.ru"
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
DEFAULT_HEADERS = {
    "User-Agent": DEFAULT_USER_AGENT,
    "Accept-Language": "ru-RU,ru;q=0.9",
}
MAX_SEARCH_PAGES = 3
MAX_SEARCH_PERIOD = 30
MAX_VACANCY_IDS = 15


class _CliArgumentParser(argparse.ArgumentParser):
    """ArgumentParser that exits with code 1 (not 2) on CLI syntax errors.

    Exit code 2 is reserved strictly for BlockedError (HTTP 403/429 / CAPTCHA).
    """

    def error(self, message: str) -> NoReturn:
        self.print_usage(sys.stderr)
        print(f"{self.prog}: error: {message}", file=sys.stderr)
        raise SystemExit(1)


def _log(msg: str) -> None:
    print(f"[hh_scraper] {msg}", file=sys.stderr, flush=True)


def clamp_pages(pages: int) -> int:
    return max(1, min(MAX_SEARCH_PAGES, pages))


def clamp_period(period: int) -> int:
    return max(1, min(MAX_SEARCH_PERIOD, period))


def normalize_vacancy_ids(raw_ids: str) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for part in raw_ids.split(","):
        vid = part.strip()
        if not vid or vid in seen:
            continue
        seen.add(vid)
        result.append(vid)
        if len(result) >= MAX_VACANCY_IDS:
            break
    return result


def build_search_url(
    base_url: str,
    *,
    text: str,
    page: int,
    period: int,
    excluded: Optional[str] = None,
    area: Optional[str] = None,
    schedule: Optional[str] = None,
    salary: Optional[str] = None,
) -> str:
    params: list[tuple[str, str]] = [
        ("text", text.strip()),
        ("order_by", "publication_time"),
        ("search_period", str(clamp_period(period))),
        ("items_on_page", "50"),
        ("page", str(max(0, page))),
    ]

    if excluded and excluded.strip():
        tokens = [t.strip() for t in excluded.split(",") if t.strip()]
        if tokens:
            params.append(("excluded_text", ", ".join(tokens)))

    if area and area.strip():
        params.append(("area", area.strip()))

    if schedule and schedule.strip():
        params.append(("schedule", schedule.strip()))

    if salary is not None and str(salary).strip():
        params.append(("salary", str(salary).strip()))
        params.append(("currency_code", "RUR"))

    return f"{base_url.rstrip('/')}/search/vacancy?{urlencode(params)}"


def _extract_response_html(page: Any) -> str:
    body = getattr(page, "body", None)
    if isinstance(body, (bytes, bytearray)) and len(body) > 0:
        encoding = getattr(page, "encoding", None) or "utf-8"
        try:
            return bytes(body).decode(encoding, errors="replace")
        except LookupError:
            return bytes(body).decode("utf-8", errors="replace")
    if isinstance(body, str) and body:
        return body

    text = getattr(page, "text", None)
    if isinstance(text, str) and text:
        return text

    html_content = getattr(page, "html_content", None)
    if isinstance(html_content, str) and html_content:
        return html_content

    return ""


def _create_session() -> FetcherSession:
    return FetcherSession(
        impersonate=None,
        stealthy_headers=False,
        timeout=20,
        retries=1,
        headers=dict(DEFAULT_HEADERS),
    )


def _sleep_between_requests(min_delay: float, max_delay: float) -> None:
    lo = max(0.0, min_delay)
    hi = max(lo, max_delay)
    if hi <= 0.0:
        return
    delay = random.uniform(lo, hi)
    if delay > 0.0:
        time.sleep(delay)


def _fetch_and_check(session: Any, url: str) -> tuple[int, str, str]:
    page = session.get(url)
    status = int(getattr(page, "status", 0) or 0)
    resp_url = str(getattr(page, "url", url) or url)
    html_text = _extract_response_html(page)

    reason = detect_blocked(status, resp_url, html_text)
    if reason is not None:
        raise BlockedError(status, reason)

    return status, resp_url, html_text


def run_search(args: argparse.Namespace) -> int:
    pages = clamp_pages(args.pages)
    period = clamp_period(args.period)
    base_url = args.base_url.rstrip("/")

    if not args.text or not args.text.strip():
        _log("error: --text must not be empty")
        return 1

    with _create_session() as session:
        for page_idx in range(pages):
            if page_idx > 0:
                _sleep_between_requests(args.min_delay, args.max_delay)

            search_url = build_search_url(
                base_url,
                text=args.text,
                page=page_idx,
                period=period,
                excluded=args.excluded,
                area=args.area,
                schedule=args.schedule,
                salary=args.salary,
            )
            _log(f"GET search page={page_idx} url={search_url}")
            status, _resp_url, html_text = _fetch_and_check(session, search_url)
            if status >= 400:
                _log(f"error: search returned HTTP {status} for {search_url}")
                return 1

            items = parse_search_html(html_text, base_url=base_url)
            _log(f"parsed {len(items)} items from page={page_idx}")
            for item in items:
                print(json.dumps(item, ensure_ascii=False), flush=True)

            if not items:
                break

    return 0


def run_vacancy(args: argparse.Namespace) -> int:
    ids = normalize_vacancy_ids(args.ids)
    if not ids:
        _log("error: no valid vacancy IDs provided")
        return 1

    base_url = args.base_url.rstrip("/")

    with _create_session() as session:
        for idx, vid in enumerate(ids):
            if idx > 0:
                _sleep_between_requests(args.min_delay, args.max_delay)

            vacancy_url = f"{base_url}/vacancy/{quote(vid, safe='')}"
            _log(f"GET vacancy id={vid} url={vacancy_url}")
            status, _resp_url, html_text = _fetch_and_check(session, vacancy_url)

            if status == 404:
                _log(f"warn: vacancy {vid} returned HTTP 404, skipping")
                continue
            if status >= 400:
                _log(f"error: vacancy {vid} returned HTTP {status}")
                return 1

            parsed = parse_vacancy_html(html_text, vid, base_url=base_url)
            if parsed is None:
                _log(f"warn: failed to parse vacancy {vid}, skipping")
                continue

            print(json.dumps(parsed, ensure_ascii=False), flush=True)

    return 0


def build_arg_parser() -> _CliArgumentParser:
    parser = _CliArgumentParser(prog="hh_scraper.py", description="Plain-HTTP hh.ru scraper")
    subparsers = parser.add_subparsers(dest="command", required=True)

    search_parser = subparsers.add_parser("search", help="Search hh.ru vacancies")
    search_parser.add_argument("--text", required=True, help="Search query text")
    search_parser.add_argument("--excluded", default=None, help="Excluded words")
    search_parser.add_argument("--area", default=None, help="HH area ID")
    search_parser.add_argument("--schedule", default=None, help="HH schedule filter")
    search_parser.add_argument("--salary", default=None, help="Minimum salary")
    search_parser.add_argument("--pages", type=int, default=2, help="Pages to fetch (clamped 1..3)")
    search_parser.add_argument("--period", type=int, default=3, help="Search period in days (clamped 1..30)")
    search_parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="Base HH URL")
    search_parser.add_argument("--min-delay", type=float, default=4.0, help="Min inter-request delay (s)")
    search_parser.add_argument("--max-delay", type=float, default=9.0, help="Max inter-request delay (s)")

    vacancy_parser = subparsers.add_parser("vacancy", help="Fetch vacancy detail pages")
    vacancy_parser.add_argument("--ids", required=True, help="Comma-separated vacancy IDs (max 15)")
    vacancy_parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="Base HH URL")
    vacancy_parser.add_argument("--min-delay", type=float, default=4.0, help="Min inter-request delay (s)")
    vacancy_parser.add_argument("--max-delay", type=float, default=9.0, help="Max inter-request delay (s)")

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_arg_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 1

    try:
        if args.command == "search":
            return run_search(args)
        if args.command == "vacancy":
            return run_vacancy(args)
        _log(f"error: unknown command {args.command}")
        return 1
    except BlockedError as exc:
        _log(f"BLOCKED: {exc}")
        return 2
    except Exception as exc:
        _log(f"FATAL: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
