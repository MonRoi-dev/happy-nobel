"""Pure HTML and JSON parsers for HeadHunter (hh.ru) search and vacancy pages.

No network calls are performed in this module.
"""

from __future__ import annotations

from datetime import datetime, timezone
import html
import json
import re
from typing import Any, Optional
from urllib.parse import urljoin

from scrapling import Selector


class BlockedError(Exception):
    """Raised when an HTTP response indicates a block, rate-limit, or CAPTCHA."""

    def __init__(self, status_code: int, reason: str) -> None:
        self.status_code = status_code
        self.reason = reason
        super().__init__(f"Blocked (HTTP {status_code}): {reason}")


_TEMPLATE_RE = re.compile(
    r"""<template\b[^>]*\bid\s*=\s*["']HH-Lux-InitialState["'][^>]*>(.*?)</template>""",
    re.DOTALL | re.IGNORECASE,
)
_SCRIPT_STYLE_RE = re.compile(
    r"<(script|style)\b[^>]*>.*?</\1>",
    re.DOTALL | re.IGNORECASE,
)
_BLOCK_TAG_RE = re.compile(
    r"<br\b[^>]*/?>|</?(?:p|div|h[1-6]|tr|ul|ol|blockquote)\b[^>]*>|<li\b[^>]*>",
    re.IGNORECASE,
)
_LI_CLOSE_RE = re.compile(r"</li\s*>", re.IGNORECASE)
_CELL_TAG_RE = re.compile(r"</?(?:td|th)\b[^>]*>", re.IGNORECASE)
_ANY_TAG_RE = re.compile(r"<[^>]+>")
_VACANCY_ID_FROM_URL_RE = re.compile(r"/vacancy/(\d+)")
_EMPLOYER_ID_FROM_URL_RE = re.compile(r"/employer/(\d+)")
_OUTER_TAG_RE = re.compile(r"^<[^>]+>|</[^>]+>\s*$", re.DOTALL)
_WORK_EXP_QA_PREFIX = "vacancy-serp__vacancy-work-experience-"

_CAPTCHA_MARKERS = (
    "hhcaptcha",
    "captcha-img",
    "recaptcha",
    "turnstile",
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _clean_text(value: Optional[str]) -> str:
    if not value:
        return ""
    cleaned = value.replace("\u00a0", " ").replace("\u202f", " ")
    return re.sub(r"\s+", " ", cleaned).strip()


def _to_int_or_none(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        digits = re.sub(r"[^\d]", "", value)
        if digits:
            return int(digits)
    return None


def extract_initial_state(html_text: str) -> Optional[dict[str, Any]]:
    """Extract and parse JSON from <template id="HH-Lux-InitialState">."""
    if not html_text:
        return None

    match = _TEMPLATE_RE.search(html_text)
    if match:
        raw_payload = html.unescape(match.group(1)).strip()
        if raw_payload:
            try:
                parsed = json.loads(raw_payload)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                pass

    # Fallback via Selector if template tag attributes/formatting differ;
    # lxml already unescapes entities in .text, so do not double-unescape.
    try:
        sel = Selector(html_text)
        tpl = sel.css("template#HH-Lux-InitialState")
        if tpl:
            raw_text = (tpl[0].text or "").strip()
            if raw_text:
                parsed = json.loads(raw_text)
                if isinstance(parsed, dict):
                    return parsed
    except Exception:
        return None

    return None


def detect_blocked(status_code: int, url: str, html_text: str) -> Optional[str]:
    """Return a block/CAPTCHA reason string if blocked, otherwise None."""
    if status_code in (403, 429):
        return f"HTTP {status_code}"

    url_lower = (url or "").lower()
    if "/account/captcha" in url_lower or "/captcha" in url_lower:
        return "captcha URL"

    html_lower = (html_text or "").lower()
    for marker in _CAPTCHA_MARKERS:
        if marker in html_lower:
            return f"captcha marker ({marker})"

    if "<form" in html_lower and "captcha" in html_lower:
        if extract_initial_state(html_text) is None:
            return "captcha form"

    return None


def strip_html_to_text(html_fragment: str) -> str:
    """Convert an HTML fragment into normalized plain text."""
    if not html_fragment:
        return ""

    text = _SCRIPT_STYLE_RE.sub(" ", html_fragment)
    text = _BLOCK_TAG_RE.sub("\n", text)
    text = _LI_CLOSE_RE.sub("", text)
    text = _CELL_TAG_RE.sub(" ", text)
    text = _ANY_TAG_RE.sub("", text)
    text = html.unescape(text)
    text = text.replace("\u00a0", " ").replace("\u202f", " ")
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _extract_compensation_fields(
    comp: Any,
) -> tuple[Optional[int], Optional[int], Optional[str], Optional[bool]]:
    if not isinstance(comp, dict) or not comp or "noCompensation" in comp:
        return None, None, None, None

    mode = comp.get("mode")
    raw_from = comp.get("from")
    if raw_from is None and mode == "MONTH":
        raw_from = comp.get("perModeFrom")

    raw_to = comp.get("to")
    if raw_to is None and mode == "MONTH":
        raw_to = comp.get("perModeTo")

    salary_from = _to_int_or_none(raw_from) if not isinstance(raw_from, str) else None
    salary_to = _to_int_or_none(raw_to) if not isinstance(raw_to, str) else None

    currency = comp.get("currencyCode")
    if not isinstance(currency, str) or not currency.strip():
        currency = None

    raw_gross = comp.get("gross")
    gross = raw_gross if isinstance(raw_gross, bool) else None

    return salary_from, salary_to, currency, gross


def _format_compensation_text(comp: Any) -> str:
    salary_from, salary_to, currency, gross = _extract_compensation_fields(comp)
    if salary_from is None and salary_to is None:
        return "Не указана"

    cur = currency or "RUR"
    if salary_from is not None and salary_to is not None:
        base = f"{salary_from} - {salary_to} {cur}"
    elif salary_from is not None:
        base = f"от {salary_from} {cur}"
    else:
        base = f"до {salary_to} {cur}"

    if gross is False:
        return f"{base} (на руки)"
    if gross is True:
        return f"{base} (до вычета налогов)"
    return base


def _parse_search_item_from_json(item: dict[str, Any], base_url: str) -> Optional[dict[str, Any]]:
    raw_vid = item.get("vacancyId")
    if raw_vid is None or str(raw_vid).strip() == "":
        return None
    vacancy_id = str(raw_vid).strip()

    company = item.get("company")
    if not isinstance(company, dict):
        company = {}

    raw_cid = company.get("id")
    company_id = str(raw_cid).strip() if raw_cid is not None and str(raw_cid).strip() else None
    company_name = _clean_text(str(company.get("visibleName") or company.get("name") or "")) or "Работодатель не указан"

    reviews = company.get("employerReviews")
    employer_rating: Optional[str] = None
    if isinstance(reviews, dict):
        raw_rating = reviews.get("totalRating")
        if raw_rating is not None and str(raw_rating).strip():
            employer_rating = str(raw_rating).strip()

    accredited = bool(company.get("accreditedITEmployer"))
    if "@trusted" in company:
        trusted = bool(company.get("@trusted"))
    else:
        trusted = bool(company.get("trusted"))

    salary_from, salary_to, currency, gross = _extract_compensation_fields(item.get("compensation"))

    experience = item.get("workExperience")
    if not isinstance(experience, str) or not experience.strip():
        experience = None

    work_formats: list[str] = []
    raw_wf = item.get("workFormats")
    if isinstance(raw_wf, list):
        for wf in raw_wf:
            if isinstance(wf, dict):
                elements = wf.get("workFormatsElement")
                if isinstance(elements, list):
                    for el in elements:
                        if isinstance(el, str) and el.strip():
                            work_formats.append(el.strip())
            elif isinstance(wf, str) and wf.strip():
                work_formats.append(wf.strip())

    area = item.get("area")
    if not isinstance(area, dict):
        area = {}
    raw_area_id = area.get("@id") if "@id" in area else area.get("id")
    area_id = str(raw_area_id).strip() if raw_area_id is not None and str(raw_area_id).strip() else None
    raw_area_name = area.get("name")
    area_name = _clean_text(raw_area_name) if isinstance(raw_area_name, str) and raw_area_name.strip() else None

    pub_time = item.get("publicationTime")
    published_at: Optional[str] = None
    if isinstance(pub_time, dict):
        val = pub_time.get("$")
        if isinstance(val, str) and val.strip():
            published_at = val.strip()
    elif isinstance(pub_time, str) and pub_time.strip():
        published_at = pub_time.strip()

    if not published_at:
        for fallback_key in ("publicationTimeIso", "creationTime"):
            val = item.get(fallback_key)
            if isinstance(val, str) and val.strip():
                published_at = val.strip()
                break
    if not published_at:
        published_at = _utc_now_iso()

    raw_responses = item.get("responsesCount")
    if raw_responses is None:
        raw_responses = item.get("totalResponsesCount")
    responses_count = _to_int_or_none(raw_responses) if not isinstance(raw_responses, str) else None

    mgr = item.get("employerManager")
    recruiter_online: Optional[bool] = None
    if isinstance(mgr, dict):
        latest = mgr.get("latestActivity")
        if latest == "online":
            recruiter_online = True
        elif latest == "offline":
            recruiter_online = False

    has_test = bool(item.get("userTestPresent") or item.get("hasTest"))
    if "@responseLetterRequired" in item:
        letter_required = bool(item.get("@responseLetterRequired"))
    else:
        letter_required = bool(item.get("responseLetterRequired"))
    closed = bool(item.get("closedForApplicants"))

    links = item.get("links")
    desktop_url = links.get("desktop") if isinstance(links, dict) else None
    url = (
        desktop_url.strip()
        if isinstance(desktop_url, str) and desktop_url.strip()
        else f"{base_url.rstrip('/')}/vacancy/{vacancy_id}"
    )

    return {
        "vacancyId": vacancy_id,
        "name": _clean_text(str(item.get("name") or "")),
        "companyId": company_id,
        "companyName": company_name,
        "employerRating": employer_rating,
        "accredited": accredited,
        "trusted": trusted,
        "salaryFrom": salary_from,
        "salaryTo": salary_to,
        "currency": currency,
        "gross": gross,
        "experience": experience,
        "workFormats": work_formats,
        "areaId": area_id,
        "areaName": area_name,
        "publishedAt": published_at,
        "responsesCount": responses_count,
        "recruiterOnline": recruiter_online,
        "hasTest": has_test,
        "letterRequired": letter_required,
        "closed": closed,
        "url": url,
    }


def _parse_currency_symbol(text: str) -> Optional[str]:
    lower = text.lower()
    if "₽" in text or "руб" in lower or "rur" in lower or "rub" in lower:
        return "RUR"
    if "$" in text or "usd" in lower:
        return "USD"
    if "€" in text or "eur" in lower:
        return "EUR"
    if "kzt" in lower or "₸" in text:
        return "KZT"
    if "byn" in lower:
        return "BYN"
    return None


def _parse_salary_text_values(
    text: str,
) -> tuple[Optional[int], Optional[int], Optional[str], Optional[bool]]:
    cleaned = _clean_text(text)
    if not cleaned:
        return None, None, None, None

    # Normalize spaces inside numbers like "350 000" -> "350000"
    compact_nums = re.sub(r"(?<=\d)\s+(?=\d)", "", cleaned)
    nums = [int(n) for n in re.findall(r"\d+", compact_nums)]
    currency = _parse_currency_symbol(cleaned)

    lower = cleaned.lower()
    gross: Optional[bool] = None
    if "на руки" in lower:
        gross = False
    elif "до вычета" in lower:
        gross = True

    salary_from: Optional[int] = None
    salary_to: Optional[int] = None
    if len(nums) >= 2:
        salary_from, salary_to = nums[0], nums[1]
    elif len(nums) == 1:
        if lower.startswith("до ") or " до " in lower:
            salary_to = nums[0]
        else:
            salary_from = nums[0]

    return salary_from, salary_to, currency, gross


def _parse_search_cards_css(html_text: str, base_url: str) -> list[dict[str, Any]]:
    sel = Selector(html_text)
    cards = sel.css('[data-qa="vacancy-serp__vacancy"]')
    now_iso = _utc_now_iso()
    results: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    if cards:
        for card in cards:
            title_els = card.css('a[data-qa="serp-item__title"]')
            if not title_els:
                title_els = card.css('a[href*="/vacancy/"]')
            if not title_els:
                continue

            title_el = title_els[0]
            href = str(title_el.attrib.get("href") or "")
            id_match = _VACANCY_ID_FROM_URL_RE.search(href)
            if not id_match:
                continue
            vacancy_id = id_match.group(1)
            if vacancy_id in seen_ids:
                continue
            seen_ids.add(vacancy_id)

            name = _clean_text(title_el.get_all_text(separator=" ", strip=True))
            url_base = base_url.rstrip("/")
            abs_href = urljoin(f"{url_base}/", href.split("?")[0]) if href else f"{url_base}/vacancy/{vacancy_id}"
            if not abs_href.startswith("http"):
                abs_href = f"{url_base}/vacancy/{vacancy_id}"

            emp_els = card.css('[data-qa="vacancy-serp__vacancy-employer"]')
            company_name = "Работодатель не указан"
            company_id: Optional[str] = None
            if emp_els:
                emp_text = _clean_text(emp_els[0].get_all_text(separator=" ", strip=True))
                if emp_text:
                    company_name = emp_text
                emp_href = str(emp_els[0].attrib.get("href") or "")
                cid_match = _EMPLOYER_ID_FROM_URL_RE.search(emp_href)
                if cid_match:
                    company_id = cid_match.group(1)

            addr_els = card.css('[data-qa="vacancy-serp__vacancy-address"]')
            area_name: Optional[str] = None
            if addr_els:
                addr_text = _clean_text(addr_els[0].get_all_text(separator=" ", strip=True))
                if addr_text:
                    area_name = addr_text

            experience: Optional[str] = None
            exp_els = card.css(f'[data-qa^="{_WORK_EXP_QA_PREFIX}"]')
            if exp_els:
                qa_val = str(exp_els[0].attrib.get("data-qa") or "")
                if qa_val.startswith(_WORK_EXP_QA_PREFIX):
                    experience = qa_val[len(_WORK_EXP_QA_PREFIX) :] or None

            work_formats: list[str] = []
            if card.css('[data-qa="vacancy-label-work-schedule-remote"]'):
                work_formats.append("REMOTE")

            salary_from: Optional[int] = None
            salary_to: Optional[int] = None
            currency: Optional[str] = None
            gross: Optional[bool] = None
            comp_els = card.css('[data-qa="vacancy-serp__vacancy-compensation"]')
            if comp_els:
                salary_from, salary_to, currency, gross = _parse_salary_text_values(
                    comp_els[0].get_all_text(separator=" ", strip=True)
                )
            else:
                data_tags = card.css("data[value]")
                num_vals: list[int] = []
                for d in data_tags:
                    if d.attrib.get("data-qa"):
                        continue
                    val = str(d.attrib.get("value") or "")
                    if val.isdigit():
                        num_vals.append(int(val))
                    elif val in ("RUB", "RUR") and currency is None:
                        currency = "RUR"
                    elif val.isalpha() and len(val) == 3 and currency is None:
                        currency = val.upper()
                if len(num_vals) >= 2:
                    salary_from, salary_to = num_vals[0], num_vals[1]
                elif len(num_vals) == 1:
                    salary_from = num_vals[0]

            rating_els = card.css('[data-qa="company-review-rating-value"]')
            employer_rating: Optional[str] = None
            if rating_els:
                r_txt = _clean_text(rating_els[0].get_all_text(separator=" ", strip=True))
                if r_txt:
                    employer_rating = r_txt

            results.append(
                {
                    "vacancyId": vacancy_id,
                    "name": name,
                    "companyId": company_id,
                    "companyName": company_name,
                    "employerRating": employer_rating,
                    "accredited": False,
                    "trusted": bool(card.css('[data-qa="trusted-employer-link"]')),
                    "salaryFrom": salary_from,
                    "salaryTo": salary_to,
                    "currency": currency,
                    "gross": gross,
                    "experience": experience,
                    "workFormats": work_formats,
                    "areaId": None,
                    "areaName": area_name,
                    "publishedAt": now_iso,
                    "responsesCount": None,
                    "recruiterOnline": None,
                    "hasTest": False,
                    "letterRequired": False,
                    "closed": False,
                    "url": abs_href,
                }
            )
        return results

    # Minimal SERP fallback if card wrappers are absent, only title links exist
    for title_el in sel.css('a[data-qa="serp-item__title"]'):
        href = str(title_el.attrib.get("href") or "")
        id_match = _VACANCY_ID_FROM_URL_RE.search(href)
        if not id_match:
            continue
        vacancy_id = id_match.group(1)
        if vacancy_id in seen_ids:
            continue
        seen_ids.add(vacancy_id)

        name = _clean_text(title_el.get_all_text(separator=" ", strip=True))
        url_base = base_url.rstrip("/")
        abs_href = urljoin(f"{url_base}/", href.split("?")[0]) if href else f"{url_base}/vacancy/{vacancy_id}"
        if not abs_href.startswith("http"):
            abs_href = f"{url_base}/vacancy/{vacancy_id}"

        results.append(
            {
                "vacancyId": vacancy_id,
                "name": name,
                "companyId": None,
                "companyName": "Работодатель не указан",
                "employerRating": None,
                "accredited": False,
                "trusted": False,
                "salaryFrom": None,
                "salaryTo": None,
                "currency": None,
                "gross": None,
                "experience": None,
                "workFormats": [],
                "areaId": None,
                "areaName": None,
                "publishedAt": now_iso,
                "responsesCount": None,
                "recruiterOnline": None,
                "hasTest": False,
                "letterRequired": False,
                "closed": False,
                "url": abs_href,
            }
        )

    return results


def parse_search_html(html_text: str, base_url: str = "https://hh.ru") -> list[dict[str, Any]]:
    """Parse an hh.ru search results page into normalized vacancy dicts."""
    if not html_text:
        return []

    state = extract_initial_state(html_text)
    if state is not None:
        vsr = state.get("vacancySearchResult")
        if isinstance(vsr, dict) and isinstance(vsr.get("vacancies"), list):
            parsed_items: list[dict[str, Any]] = []
            for item in vsr["vacancies"]:
                if isinstance(item, dict):
                    parsed = _parse_search_item_from_json(item, base_url)
                    if parsed is not None:
                        parsed_items.append(parsed)
            return parsed_items

    return _parse_search_cards_css(html_text, base_url)


def _extract_key_skills(raw_skills: Any) -> list[str]:
    items: list[Any] = []
    if isinstance(raw_skills, list):
        items = raw_skills
    elif isinstance(raw_skills, dict):
        nested = raw_skills.get("keySkill")
        if isinstance(nested, list):
            items = nested

    skills: list[str] = []
    seen: set[str] = set()
    for entry in items:
        skill_text = ""
        if isinstance(entry, str):
            skill_text = _clean_text(entry)
        elif isinstance(entry, dict):
            val = entry.get("name") or entry.get("text") or entry.get("$")
            if isinstance(val, str):
                skill_text = _clean_text(val)
        if skill_text and skill_text not in seen:
            seen.add(skill_text)
            skills.append(skill_text)
    return skills


def _parse_vacancy_css(
    html_text: str,
    vacancy_id: str,
    base_url: str,
) -> Optional[dict[str, Any]]:
    sel = Selector(html_text)
    title_els = sel.css('[data-qa="vacancy-title"]')
    desc_els = sel.css('[data-qa="vacancy-description"]')

    if not title_els and not desc_els:
        return None

    name = _clean_text(title_els[0].get_all_text(separator=" ", strip=True)) if title_els else ""
    if not name and not desc_els:
        return None

    company_els = sel.css('[data-qa="vacancy-company-name"]')
    company_name = (
        _clean_text(company_els[0].get_all_text(separator=" ", strip=True))
        if company_els
        else ""
    ) or "Работодатель не указан"

    salary_els = sel.css(
        '[data-qa="vacancy-salary"], '
        '[data-qa="vacancy-salary-compensation-type-net"], '
        '[data-qa="vacancy-salary-compensation-type-gross"]'
    )
    salary_text = (
        _clean_text(salary_els[0].get_all_text(separator=" ", strip=True))
        if salary_els
        else ""
    ) or "Не указана"

    description_html = ""
    if desc_els:
        outer = str(desc_els[0].html_content or "")
        inner = _OUTER_TAG_RE.sub("", outer).strip()
        description_html = inner or outer

    description_text = strip_html_to_text(description_html)

    skills: list[str] = []
    seen_skills: set[str] = set()
    for node in sel.css('[data-qa="skills-element"], [data-qa="bloko-tag__text"]'):
        skill = _clean_text(node.get_all_text(separator=" ", strip=True))
        if skill and skill not in seen_skills:
            seen_skills.add(skill)
            skills.append(skill)

    archived = bool(sel.css('[data-qa="vacancy-archive-description"]'))

    return {
        "vacancyId": str(vacancy_id),
        "name": name,
        "companyName": company_name,
        "salaryText": salary_text,
        "descriptionHtml": description_html,
        "descriptionText": description_text,
        "keySkills": skills,
        "archived": archived,
        "hasTest": False,
        "letterRequired": False,
        "responsesCount": None,
        "url": f"{base_url.rstrip('/')}/vacancy/{vacancy_id}",
    }


def parse_vacancy_html(
    html_text: str,
    vacancy_id: str,
    base_url: str = "https://hh.ru",
) -> Optional[dict[str, Any]]:
    """Parse an hh.ru vacancy detail page into a normalized dict."""
    if not html_text:
        return None

    state = extract_initial_state(html_text)
    if state is not None:
        vv = state.get("vacancyView")
        vf = vv.get("vacancyFull") if isinstance(vv, dict) else None
        if isinstance(vf, dict):
            vacancy = vf.get("vacancy")
            extra = vf.get("extraVacancyFields")
            if not isinstance(extra, dict):
                extra = {}
            if isinstance(vacancy, dict) and vacancy:
                vid = str(vacancy.get("vacancyId") or vacancy_id).strip()
                name = _clean_text(str(vacancy.get("name") or ""))
                company = vacancy.get("company")
                if not isinstance(company, dict):
                    company = {}
                company_name = (
                    _clean_text(str(company.get("visibleName") or company.get("name") or ""))
                    or "Работодатель не указан"
                )
                salary_text = _format_compensation_text(vacancy.get("compensation"))
                description_html = str(vacancy.get("description") or "")
                description_text = strip_html_to_text(description_html)
                key_skills = _extract_key_skills(vacancy.get("keySkills"))

                status_obj = vacancy.get("status")
                if not isinstance(status_obj, dict):
                    status_obj = {}
                archived = bool(
                    vacancy.get("archived")
                    or status_obj.get("archived")
                    or status_obj.get("hiddenInArchive")
                    or extra.get("archived")
                )

                has_test = bool(
                    vacancy.get("hasTest")
                    or vacancy.get("userTestPresent")
                    or extra.get("hasTest")
                    or extra.get("userTestPresent")
                )

                if "@responseLetterRequired" in vacancy:
                    letter_required = bool(vacancy.get("@responseLetterRequired"))
                elif "responseLetterRequired" in vacancy:
                    letter_required = bool(vacancy.get("responseLetterRequired"))
                else:
                    letter_required = bool(extra.get("responseLetterRequired"))

                raw_responses = extra.get("totalResponsesCount")
                if raw_responses is None:
                    raw_responses = extra.get("vacancyResponsesCount")
                if raw_responses is None:
                    raw_responses = vacancy.get("responsesCount")
                if raw_responses is None:
                    raw_responses = vacancy.get("totalResponsesCount")
                responses_count = (
                    _to_int_or_none(raw_responses)
                    if not isinstance(raw_responses, str)
                    else None
                )

                links = vacancy.get("links")
                if not isinstance(links, dict):
                    links = vf.get("links")
                desktop_url = links.get("desktop") if isinstance(links, dict) else None
                url = (
                    desktop_url.strip()
                    if isinstance(desktop_url, str) and desktop_url.strip()
                    else f"{base_url.rstrip('/')}/vacancy/{vid}"
                )

                return {
                    "vacancyId": vid,
                    "name": name,
                    "companyName": company_name,
                    "salaryText": salary_text,
                    "descriptionHtml": description_html,
                    "descriptionText": description_text,
                    "keySkills": key_skills,
                    "archived": archived,
                    "hasTest": has_test,
                    "letterRequired": letter_required,
                    "responsesCount": responses_count,
                    "url": url,
                }

    return _parse_vacancy_css(html_text, str(vacancy_id), base_url)
