"""reddit_triage.py
================
Read-only triage module for scouting prospect threads on Reddit (r/mcp, r/MCPservers,
r/webscraping, r/aiagents) without autonomous posting or credentials exposure.

Supports:
1. Official Reddit OAuth2 read-only client_credentials (oauth.reddit.com) via env vars
2. RSS/Atom fallback with clean custom User-Agent and gentle pacing
3. Offline mock fixture parsing for development & testing
4. Multi-factor scoring (recency <4h, low comments <10, x402-cluster pain-point keywords)
5. Grounded, human, zero-hype draft reply generation adhering to project rules
6. Clean Markdown digest generation and REDDIT_LOG.md appending
"""

from __future__ import annotations

import argparse
import base64
import html
import json
import os
import re
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

DEFAULT_USER_AGENT = os.environ.get(
    "REDDIT_USER_AGENT",
    "windows:x402-cluster-triage:v1.0.0 (by /u/YOUR_REDDIT_USERNAME; educational triage)"
)

DEFAULT_SUBREDDITS = ["mcp", "MCPservers", "webscraping", "aiagents"]

# Keyword taxonomy mapped to pain points x402-cluster deterministically solves
KEYWORD_WEIGHTS: Dict[str, Dict[str, Any]] = {
    "token_bloat": {
        "weight": 25,
        "max_points": 50,
        "terms": [
            "raw html", "html tokens", "token limit", "token bloat",
            "context window", "context limits", "html to json", "dom to json",
            "too many tokens", "markdown converter", "clean html", "truncate html"
        ]
    },
    "browser_infra": {
        "weight": 20,
        "max_points": 40,
        "terms": [
            "playwright", "puppeteer", "selenium", "docker ram", "browser crash",
            "memory leak", "ram bloat", "headless chrome", "scraping proxy",
            "browser rendering", "browser-use", "browser agent"
        ]
    },
    "structured_schema": {
        "weight": 20,
        "max_points": 40,
        "terms": [
            "schema extraction", "extract json", "web schema", "structured data",
            "pydantic", "json schema", "extract fields", "structured output",
            "scrape json", "entity extraction"
        ]
    },
    "mcp_tools": {
        "weight": 20,
        "max_points": 40,
        "terms": [
            "mcp server", "model context protocol", "web scraping mcp",
            "scraping mcp", "fetch mcp", "claude mcp", "mcp tool", "mcp client"
        ]
    },
    "pricing_compliance": {
        "weight": 15,
        "max_points": 30,
        "terms": [
            "pay per call", "pay per request", "micropayment", "zero signup",
            "api key cost", "cloudflare turnstile", "captcha bypass", "pii check"
        ]
    }
}

NEGATIVE_TERMS = [
    "[hiring]", "job offer", "for hire", "freelance wanted", "resume",
    "weekly casual", "monthly digest", "moderator announcement", "subreddit rules"
]


@dataclass
class RedditPost:
    id: str
    subreddit: str
    title: str
    body: str
    author: str
    url: str
    permalink: str
    created_utc: float
    num_comments: int
    upvotes: int
    source: str = "unknown"
    triage_score: float = 0.0
    matched_categories: List[str] = field(default_factory=list)
    matched_terms: List[str] = field(default_factory=list)
    score_reasons: List[str] = field(default_factory=list)
    draft_reply: str = ""

    @property
    def full_permalink(self) -> str:
        if self.permalink.startswith("http"):
            return self.permalink
        clean = self.permalink.lstrip("/")
        return f"https://www.reddit.com/{clean}"

    @property
    def age_hours(self) -> float:
        now = datetime.now(timezone.utc).timestamp()
        return max(0.0, (now - self.created_utc) / 3600.0)


# ==============================================================================
# 1. Scoring & Rule-Compliant Copywriting Generation
# ==============================================================================

def score_post(post: RedditPost, current_time: Optional[float] = None) -> RedditPost:
    """Calculates recency, engagement, and keyword relevance scores for a post."""
    now = current_time if current_time is not None else datetime.now(timezone.utc).timestamp()
    age_hours = max(0.0, (now - post.created_utc) / 3600.0)

    score = 0.0
    reasons: List[str] = []
    matched_cats: List[str] = []
    matched_terms: List[str] = []

    combined_text = f"{post.title} {post.body}".lower()

    # Negative term filter (e.g. hiring, meta announcements)
    for neg in NEGATIVE_TERMS:
        if neg in combined_text:
            score -= 50.0
            reasons.append(f"Penalty: contains negative term '{neg}' (-50)")

    # 1. Recency Scoring (<4h is golden window)
    if age_hours <= 4.0:
        score += 30.0
        reasons.append(f"Fresh: posted {age_hours:.1f}h ago (<4h) (+30)")
    elif age_hours <= 12.0:
        score += 15.0
        reasons.append(f"Active: posted {age_hours:.1f}h ago (<12h) (+15)")
    elif age_hours <= 24.0:
        score += 5.0
        reasons.append(f"Warm: posted {age_hours:.1f}h ago (<24h) (+5)")
    else:
        reasons.append(f"Older: posted {age_hours:.1f}h ago (>24h) (+0)")

    # 2. Saturation / Comment Count Scoring (<10 comments ideal for visibility)
    if post.num_comments < 10:
        score += 25.0
        reasons.append(f"Uncrowded: only {post.num_comments} comments (<10) (+25)")
    elif post.num_comments <= 25:
        score += 10.0
        reasons.append(f"Moderate: {post.num_comments} comments (10-25) (+10)")
    else:
        score -= 10.0
        reasons.append(f"Crowded: {post.num_comments} comments (>25) (-10)")

    # 3. Keyword / Pain-Point Matching
    for cat, conf in KEYWORD_WEIGHTS.items():
        cat_matches = []
        for term in conf["terms"]:
            if term in combined_text:
                cat_matches.append(term)
        if cat_matches:
            matched_cats.append(cat)
            matched_terms.extend(cat_matches)
            pts = min(conf["max_points"], len(cat_matches) * conf["weight"])
            score += pts
            reasons.append(f"Pain point [{cat}]: matched {cat_matches} (+{pts})")

    post.triage_score = round(max(0.0, score), 1)
    post.matched_categories = matched_cats
    post.matched_terms = list(dict.fromkeys(matched_terms))
    post.score_reasons = reasons

    post.draft_reply = generate_draft_reply(post)
    return post


EXPLICIT_RECOMMENDATION_CUES = [
    "recommend", "looking for", "is there an", "favorite", "any tool",
    "alternatives", "suggest", "which mcp", "what mcp", "repo", "library",
    "best tool", "what do you use", "what are you using"
]


def generate_draft_reply(post: RedditPost) -> str:
    """Generates a grounded, natural, zero-hype reply draft adhering strictly to CLAUDE.md/GEMINI.md.
    
    Default angle: pure peer-to-peer engineering advice with zero raw workers.dev URLs
    and zero unsolicited curl pitches. Only mentions x402-cluster if OP explicitly asks
    for tool or repo recommendations.
    """
    cats = set(post.matched_categories)
    terms = set(post.matched_terms)
    combined = f"{post.title} {post.body}".lower()

    asks_for_tool = any(cue in combined for cue in EXPLICIT_RECOMMENDATION_CUES)

    # --------------------------------------------------------------------------
    # Case A: Post explicitly asks for tool/repo/MCP recommendations
    # --------------------------------------------------------------------------
    if asks_for_tool:
        if "token_bloat" in cats or "raw html" in terms or "token limit" in terms:
            return (
                "if you are feeding raw html or full dom trees into your agent, token limits and context drift happen fast.\n\n"
                "the architectural pattern that works best is running headless chromium on an edge worker, stripping non-text elements "
                "(svg, scripts, css), and running a deterministic extraction pass that returns only the flat json schema you requested.\n\n"
                "if you want an existing mcp server implementing this, check out x402-cluster (listed on the official mcp registry as "
                "`io.github.ianshelp/x402-cluster`). it runs on cloudflare browser rendering and has a free preview_extract tool "
                "so you can test schema output with zero signup before setting up keys."
            )

        if "browser_infra" in cats or "playwright" in terms or "docker ram" in terms or "memory leak" in terms:
            return (
                "local docker playwright containers get heavy quickly because chromium renderer processes leak ram unless aggressively recycled.\n\n"
                "moving browser rendering out of your local containers to a serverless browser pool (like cloudflare browser rendering) solves the local crash problem completely.\n\n"
                "if you need a ready-made mcp server for this, look at x402-cluster on github / official mcp registry (`io.github.ianshelp/x402-cluster`). "
                "it handles the headless chromium execution at the edge and gives you a free preview tool to verify dynamic extraction without running local browser containers."
            )

        if "mcp_tools" in cats or "web scraping mcp" in terms:
            return (
                "for web scraping via mcp, you generally want something that executes dynamic js but doesn't dump 50k tokens of raw html into your agent.\n\n"
                "we built and open-sourced x402-cluster (official registry id: `io.github.ianshelp/x402-cluster`). it connects via standard streamable http, "
                "blocks images and fonts automatically to stay responsive, and returns strict flat json schemas matching your requested keys. "
                "you can test it with the zero-auth preview_extract tool before wiring up any keys."
            )

        # General recommendation
        return (
            "for structured web data extraction in agent workflows, running headless chromium at the edge with strict schema enforcement avoids both local docker crashes and prompt bloat.\n\n"
            "take a look at x402-cluster on the official mcp registry (`io.github.ianshelp/x402-cluster`). it includes a free zero-auth preview tool so you can check extraction accuracy on your target urls."
        )

    # --------------------------------------------------------------------------
    # Case B: Pure peer-to-peer engineering advice (Default - no pitches/URLs)
    # --------------------------------------------------------------------------
    if "token_bloat" in cats or "raw html" in terms or "token limit" in terms:
        return (
            "if you are passing raw html or full dom snapshots into an llm context, context degradation and token cost scale fast.\n\n"
            "a practical architecture is to strip non-content tags (svg, script, style, nav) at fetch time or run an intermediate extraction step with a fast small model (or edge worker) that maps the cleaned text into a strict flat json schema before handing it to your primary agent.\n\n"
            "that way your main agent only consumes ~200 tokens of clean json per page instead of 50k tokens of raw html."
        )

    if "browser_infra" in cats or "playwright" in terms or "docker ram" in terms or "memory leak" in terms:
        return (
            "running local playwright or chrome instances in docker containers usually hits memory leaks over time because chromium leaves zombie renderer processes around unless you explicitly manage them.\n\n"
            "a few quick fixes that help locally:\n"
            "1. pass `--disable-dev-shm-usage` and `--no-sandbox` to chrome launch args so it doesn't exhaust the small docker /dev/shm partition.\n"
            "2. use route interception to abort heavy asset types (`image`, `media`, `font`, `stylesheet`) so you aren't rendering textures and fonts you don't need.\n"
            "3. close and recreate the browser context after every 15-20 pages rather than keeping one long-lived page open.\n\n"
            "if you scale to concurrent agents, offloading the headless chromium execution to a serverless browser rendering pool (e.g. cloudflare browser run) eliminates the local container crash problem entirely."
        )

    if "structured_schema" in cats:
        return (
            "for reliable schema extraction from live sites, you generally want deterministic flat json rather than asking the llm for free-form json.\n\n"
            "prompting the model with a strict schema where missing fields must be null (never omitted or guessed) keeps downstream agent logic from breaking. also blocking images and web fonts during the scrape cuts page load time in half without hurting text extraction."
        )

    # General technical advice
    return (
        "for dynamic sites with client-side rendering, standard requests/httpx won't execute the javascript, while full browser agents burn a lot of compute.\n\n"
        "an effective middle ground is running a lightweight headless chromium pass with aggressive resource blocking (abort images/fonts/media), waiting for networkidle, and extracting only the specific entity keys you need."
    )


# ==============================================================================
# 2. Parsing Logic (OAuth2 JSON & RSS/Atom XML)
# ==============================================================================

def parse_reddit_json(data: Dict[str, Any], source: str = "oauth") -> List[RedditPost]:
    """Parses Reddit API listing JSON (from oauth.reddit.com or mock fixtures)."""
    posts: List[RedditPost] = []
    children = data.get("data", {}).get("children", [])

    for child in children:
        d = child.get("data", {})
        post_id = d.get("id", "")
        if not post_id:
            continue

        title = d.get("title", "")
        selftext = d.get("selftext", "")
        subreddit = d.get("subreddit", "")
        author = d.get("author", "[deleted]")
        permalink = d.get("permalink", f"/r/{subreddit}/comments/{post_id}/")
        url = d.get("url", f"https://www.reddit.com{permalink}")
        created_utc = float(d.get("created_utc", 0.0))
        num_comments = int(d.get("num_comments", 0))
        upvotes = int(d.get("score", 0))

        post = RedditPost(
            id=post_id,
            subreddit=subreddit,
            title=title,
            body=selftext,
            author=author,
            url=url,
            permalink=permalink,
            created_utc=created_utc,
            num_comments=num_comments,
            upvotes=upvotes,
            source=source
        )
        posts.append(post)

    return posts


def parse_atom_xml(xml_content: str, source: str = "rss") -> List[RedditPost]:
    """Parses Reddit's Atom RSS XML feed into structured RedditPost objects."""
    posts: List[RedditPost] = []
    try:
        root = ET.fromstring(xml_content)
    except ET.ParseError:
        return posts

    atom_ns = {"atom": "http://www.w3.org/2005/Atom"}

    for entry in root.findall("atom:entry", atom_ns):
        title_elem = entry.find("atom:title", atom_ns)
        title = title_elem.text if title_elem is not None and title_elem.text else ""

        link_elem = entry.find("atom:link", atom_ns)
        link = link_elem.attrib.get("href", "") if link_elem is not None else ""

        content_elem = entry.find("atom:content", atom_ns)
        raw_html = content_elem.text if content_elem is not None and content_elem.text else ""
        # Clean basic HTML tags to plain text
        clean_body = re.sub(r"<[^>]+>", " ", raw_html)
        clean_body = html.unescape(clean_body).strip()
        clean_body = re.sub(r"\s+", " ", clean_body)

        updated_elem = entry.find("atom:updated", atom_ns)
        created_utc = datetime.now(timezone.utc).timestamp()
        if updated_elem is not None and updated_elem.text:
            try:
                # e.g. 2026-11-28T18:00:00+00:00 or with Z
                dt_str = updated_elem.text.replace("Z", "+00:00")
                dt = datetime.fromisoformat(dt_str)
                created_utc = dt.timestamp()
            except ValueError:
                pass

        author_elem = entry.find("atom:author/atom:name", atom_ns)
        author = author_elem.text if author_elem is not None and author_elem.text else "[unknown]"
        if author.startswith("/u/"):
            author = author[3:]

        # Extract subreddit and ID from link
        # e.g. https://www.reddit.com/r/mcp/comments/1abc23/title_slug/
        sub_match = re.search(r"/r/([^/]+)/comments/([^/]+)", link)
        subreddit = sub_match.group(1) if sub_match else "unknown"
        post_id = sub_match.group(2) if sub_match else f"rss_{abs(hash(link)) % 1000000}"

        permalink = f"/r/{subreddit}/comments/{post_id}/" if sub_match else link

        post = RedditPost(
            id=post_id,
            subreddit=subreddit,
            title=title,
            body=clean_body,
            author=author,
            url=link,
            permalink=permalink,
            created_utc=created_utc,
            num_comments=0,  # Atom feeds omit live comment counts; triage scoring handles this
            upvotes=1,
            source=source
        )
        posts.append(post)

    return posts


# ==============================================================================
# 3. Fetch Adapters (OAuth2 client_credentials & RSS fallback)
# ==============================================================================

def get_oauth_token(client_id: str, client_secret: str, user_agent: str) -> Optional[str]:
    """Retrieves an app-only OAuth2 bearer token from Reddit using client_credentials."""
    import urllib.request
    token_url = "https://www.reddit.com/api/v1/access_token"
    auth_str = f"{client_id}:{client_secret}"
    b64_auth = base64.b64encode(auth_str.encode("utf-8")).decode("utf-8")

    data = urllib.parse.urlencode({"grant_type": "client_credentials"}).encode("utf-8")
    req = urllib.request.Request(
        token_url,
        data=data,
        headers={
            "Authorization": f"Basic {b64_auth}",
            "User-Agent": user_agent,
            "Content-Type": "application/x-www-form-urlencoded"
        }
    )

    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
            return payload.get("access_token")
    except Exception as err:
        print(f"[-] Reddit OAuth token request failed: {err}", file=sys.stderr)
        return None


def fetch_subreddit_oauth(
    subreddit: str,
    access_token: str,
    user_agent: str,
    limit: int = 25
) -> List[RedditPost]:
    """Fetches new posts via authenticated oauth.reddit.com endpoint."""
    import urllib.request
    url = f"https://oauth.reddit.com/r/{subreddit}/new.json?limit={limit}"
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {access_token}",
            "User-Agent": user_agent
        }
    )

    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return parse_reddit_json(data, source=f"oauth:{subreddit}")
    except Exception as err:
        print(f"[-] OAuth fetch failed for r/{subreddit}: {err}", file=sys.stderr)
        return []


def fetch_subreddit_rss(
    subreddit: str,
    user_agent: str,
    sleep_delay: float = 3.0
) -> List[RedditPost]:
    """Fetches new posts via Reddit's RSS/Atom feed with pacing and fallback URLs."""
    import urllib.request
    import urllib.error
    time.sleep(sleep_delay)  # Gentle delay to respect rate limit cooldowns
    
    candidate_urls = [
        f"https://www.reddit.com/r/{subreddit}/new/.rss",
        f"https://www.reddit.com/r/{subreddit}/.rss",
        f"https://old.reddit.com/r/{subreddit}/.rss"
    ]

    for url in candidate_urls:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": user_agent,
                "Accept": "application/atom+xml,application/xml,text/xml"
            }
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                content_type = resp.headers.get("Content-Type", "")
                data_bytes = resp.read()
                xml_data = data_bytes.decode("utf-8", errors="ignore")
                
                # Verify it's actually XML and not an HTML challenge
                if "<feed" in xml_data or "<rss" in xml_data:
                    posts = parse_atom_xml(xml_data, source=f"rss:{subreddit}")
                    if posts:
                        print(f"[+] Successfully fetched {len(posts)} posts from {url}")
                        return posts
        except urllib.error.HTTPError as err:
            if err.code == 429:
                print(f"[!] Rate limited (HTTP 429) fetching {url}. Unauthenticated cooldown still active.", file=sys.stderr)
                return []
            elif err.code == 404:
                continue  # Try next candidate URL
            else:
                print(f"[-] HTTP {err.code} fetching {url}: {err.reason}", file=sys.stderr)
        except Exception as err:
            print(f"[-] RSS fetch failed for {url}: {err}", file=sys.stderr)
            
    return []


# ==============================================================================
# 4. Digest Generation & Logging
# ==============================================================================

def generate_markdown_digest(
    posts: List[RedditPost],
    scanned_subs: List[str],
    mode: str,
    min_score: float = 25.0
) -> str:
    """Produces a clean, human-readable Markdown digest of triage prospects."""
    now_str = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    qualified = [p for p in posts if p.triage_score >= min_score]
    qualified.sort(key=lambda p: p.triage_score, reverse=True)

    lines = [
        f"# Reddit Triage Digest — {now_str}",
        f"**Scanned Subreddits:** {', '.join(['r/' + s for s in scanned_subs])}",
        f"**Fetch Mode:** `{mode}` | **Total Fetched:** {len(posts)} | **Qualified Prospects:** {len(qualified)} (Score >= {min_score})",
        "",
        "---",
        ""
    ]

    if not qualified:
        lines.append("*No posts met the minimum qualification score. All clear for this window.*")
        lines.append("")
        return "\n".join(lines)

    for idx, post in enumerate(qualified, start=1):
        lines.append(f"### {idx}. [{post.title}]({post.full_permalink})")
        lines.append(
            f"**Subreddit:** r/{post.subreddit} | "
            f"**Author:** u/{post.author} | "
            f"**Age:** {post.age_hours:.1f}h ago | "
            f"**Comments:** {post.num_comments} | "
            f"**Triage Score:** **{post.triage_score}**"
        )
        lines.append("")
        lines.append("**Scoring Breakdown:**")
        for reason in post.score_reasons:
            lines.append(f"- {reason}")
        lines.append("")

        snippet = (post.body[:280] + "...") if len(post.body) > 280 else post.body
        if snippet:
            lines.append(f"> **OP Snippet:** {snippet}")
            lines.append("")

        lines.append("#### Suggested Reply Draft (Review Before Posting):")
        lines.append("```text")
        lines.append(post.draft_reply)
        lines.append("```")
        lines.append("")
        lines.append("---")
        lines.append("")

    return "\n".join(lines)


def append_to_reddit_log(
    log_path: Path,
    post: RedditPost,
    status: str = "REVIEWED",
    notes: str = ""
) -> None:
    """Appends reviewed or posted entries to REDDIT_LOG.md as specified in CLAUDE.md."""
    now_str = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    header = "# Reddit Activity Log\n\n| Timestamp | Subreddit | Post Title | Status | Link | Notes |\n|---|---|---|---|---|---|\n"

    if not log_path.exists():
        log_path.write_text(header, encoding="utf-8")

    clean_title = post.title.replace("|", "-")
    entry_line = f"| {now_str} | r/{post.subreddit} | {clean_title} | {status} | [Link]({post.full_permalink}) | {notes} |\n"

    with log_path.open("a", encoding="utf-8") as f:
        f.write(entry_line)


# ==============================================================================
# 5. CLI Orchestration & Offline Fixture Runner
# ==============================================================================

MOCK_OAUTH_FIXTURE = {
    "data": {
        "children": [
            {
                "data": {
                    "id": "mock_p1",
                    "subreddit": "mcp",
                    "title": "How to avoid token bloat when passing raw html to LLMs?",
                    "selftext": "I am building a web scraping agent using Playwright and Claude. Every time I fetch a page the raw html is like 60,000 tokens and hits my context limits. Is there an MCP server that extracts just the JSON schema I need?",
                    "author": "dev_builder",
                    "permalink": "/r/mcp/comments/mock_p1/how_to_avoid_token_bloat/",
                    "url": "https://reddit.com/r/mcp/comments/mock_p1/",
                    "created_utc": time.time() - 3600,  # 1 hour ago
                    "num_comments": 3,
                    "score": 12
                }
            },
            {
                "data": {
                    "id": "mock_p2",
                    "subreddit": "aiagents",
                    "title": "Playwright Docker container keeps crashing with RAM memory leak",
                    "selftext": "Running 4 browser agent instances locally in Docker and after 30 minutes headless chrome eats 6GB RAM and kills the container. Anyone using edge browser rendering or an API?",
                    "author": "docker_ops",
                    "permalink": "/r/aiagents/comments/mock_p2/playwright_docker_crashing/",
                    "url": "https://reddit.com/r/aiagents/comments/mock_p2/",
                    "created_utc": time.time() - 7200,  # 2 hours ago
                    "num_comments": 6,
                    "score": 18
                }
            },
            {
                "data": {
                    "id": "mock_p3",
                    "subreddit": "webscraping",
                    "title": "[Hiring] Looking for senior scraper to build custom scrapers",
                    "selftext": "We are hiring contract devs to scrape ecommerce sites. DM with resume.",
                    "author": "recruiter_john",
                    "permalink": "/r/webscraping/comments/mock_p3/hiring_scrapers/",
                    "url": "https://reddit.com/r/webscraping/comments/mock_p3/",
                    "created_utc": time.time() - 1800,  # 30 min ago
                    "num_comments": 2,
                    "score": 4
                }
            },
            {
                "data": {
                    "id": "mock_p4",
                    "subreddit": "MCPservers",
                    "title": "What are your favorite MCP servers for data extraction?",
                    "selftext": "Looking for recommendations on reliable MCP servers for structured data and schema extraction. Tried fetch-mcp but need something that handles dynamic pages.",
                    "author": "agent_fan",
                    "permalink": "/r/MCPservers/comments/mock_p4/favorite_mcp_servers/",
                    "url": "https://reddit.com/r/MCPservers/comments/mock_p4/",
                    "created_utc": time.time() - 10800,  # 3 hours ago
                    "num_comments": 5,
                    "score": 15
                }
            }
        ]
    }
}


def run_triage(
    mode: str = "auto",
    subreddits: Optional[List[str]] = None,
    output_path: Optional[str] = None,
    min_score: float = 25.0
) -> str:
    """Executes the triage workflow according to selected mode."""
    subs = subreddits or DEFAULT_SUBREDDITS
    client_id = os.environ.get("REDDIT_CLIENT_ID")
    client_secret = os.environ.get("REDDIT_CLIENT_SECRET")
    user_agent = DEFAULT_USER_AGENT

    all_posts: List[RedditPost] = []
    effective_mode = mode

    if mode == "mock":
        effective_mode = "offline_mock"
        raw_posts = parse_reddit_json(MOCK_OAUTH_FIXTURE, source="mock_fixture")
        for p in raw_posts:
            all_posts.append(score_post(p))

    elif mode == "oauth" or (mode == "auto" and client_id and client_secret):
        if not client_id or not client_secret:
            raise ValueError("REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET are required for OAuth mode.")
        effective_mode = "oauth2_client_credentials"
        token = get_oauth_token(client_id, client_secret, user_agent)
        if not token:
            print("[-] OAuth token acquisition failed. Aborting to prevent live unauthenticated spam.", file=sys.stderr)
            return ""
        for s in subs:
            posts = fetch_subreddit_oauth(s, token, user_agent)
            for p in posts:
                all_posts.append(score_post(p))

    elif mode == "rss":
        effective_mode = "rss_fallback"
        for s in subs:
            posts = fetch_subreddit_rss(s, user_agent)
            for p in posts:
                all_posts.append(score_post(p))
    else:
        print("[!] No OAuth credentials found and live RSS is not forced. Run with --mode mock to test offline, or configure REDDIT_CLIENT_ID.", file=sys.stderr)
        return ""

    digest = generate_markdown_digest(all_posts, subs, effective_mode, min_score=min_score)

    if output_path:
        out = Path(output_path)
        out.write_text(digest, encoding="utf-8")
        print(f"[+] Digest written to {out}")

    return digest


def main() -> None:
    parser = argparse.ArgumentParser(description="Zero-cost, read-only Reddit triage tool for x402-cluster.")
    parser.add_argument("--mode", choices=["auto", "oauth", "rss", "mock"], default="mock",
                        help="Triage fetch mode (default: mock for offline safety).")
    parser.add_argument("--subreddits", type=str, default=",".join(DEFAULT_SUBREDDITS),
                        help="Comma-separated list of subreddits to scan.")
    parser.add_argument("--output", type=str, default=None,
                        help="Optional file path to write Markdown digest to.")
    parser.add_argument("--min-score", type=float, default=25.0,
                        help="Minimum triage score to include in digest.")

    args = parser.parse_args()
    subs = [s.strip() for s in args.subreddits.split(",") if s.strip()]

    digest = run_triage(
        mode=args.mode,
        subreddits=subs,
        output_path=args.output,
        min_score=args.min_score
    )

    if not args.output and digest:
        print(digest)


if __name__ == "__main__":
    main()
