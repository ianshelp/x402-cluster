"""test_reddit_triage.py
=====================
Offline unit tests for Reddit triage module.
Runs 100% locally with zero live HTTP calls.
"""

import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
import tempfile

from reddit_triage import (
    RedditPost,
    score_post,
    parse_reddit_json,
    parse_atom_xml,
    generate_markdown_digest,
    generate_draft_reply,
    append_to_reddit_log,
    run_triage
)


MOCK_ATOM_XML = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>r/mcp: newest submissions</title>
  <entry>
    <title>Need an MCP server to extract structured json from dynamic sites without Playwright ram bloat</title>
    <link href="https://www.reddit.com/r/mcp/comments/entry123/need_an_mcp_server/"/>
    <id>t3_entry123</id>
    <updated>2026-11-28T18:00:00+00:00</updated>
    <author>
      <name>/u/sample_dev</name>
    </author>
    <content type="html">&lt;p&gt;Every time I run Playwright in docker the container hits memory leak issues and crashes. Also feeding raw html to the model hits my token limit. Looking for an MCP tool that returns schema extraction.&lt;/p&gt;</content>
  </entry>
  <entry>
    <title>[Hiring] Python scraper dev needed</title>
    <link href="https://www.reddit.com/r/mcp/comments/entry456/hiring_dev/"/>
    <id>t3_entry456</id>
    <updated>2026-11-28T17:30:00+00:00</updated>
    <author>
      <name>/u/recruiter_bob</name>
    </author>
    <content type="html">&lt;p&gt;Need someone to build a custom crawler. DM resume.&lt;/p&gt;</content>
  </entry>
</feed>
"""


class TestRedditTriage(unittest.TestCase):

    def test_scoring_high_intent_fresh_post(self):
        now = time.time()
        post = RedditPost(
            id="p1",
            subreddit="mcp",
            title="How to stop raw html token bloat in scraping agent?",
            body="My agent uses Playwright and dumps raw html into Claude. Token limit gets blown. Need clean schema extraction.",
            author="testuser",
            url="https://reddit.com/r/mcp/comments/p1/",
            permalink="/r/mcp/comments/p1/",
            created_utc=now - 1800,  # 30 mins ago (<4h)
            num_comments=4,           # <10 comments
            upvotes=10
        )

        scored = score_post(post, current_time=now)
        # Freshness (+30) + Low saturation (+25) + Keywords (token_bloat, browser_infra, structured_schema)
        self.assertGreaterEqual(scored.triage_score, 75.0)
        self.assertIn("token_bloat", scored.matched_categories)
        self.assertIn("browser_infra", scored.matched_categories)
        self.assertIn("raw html", scored.matched_terms)
        
        # Peer-to-peer engineering advice by default (no raw URLs, no unsolicited curl)
        self.assertNotIn("workers.dev", scored.draft_reply)
        self.assertNotIn("curl", scored.draft_reply)
        self.assertIn("strip non-content tags", scored.draft_reply)
        # Tone check: no em-dashes
        self.assertNotIn("—", scored.draft_reply)

    def test_draft_reply_when_asking_for_recommendations(self):
        now = time.time()
        post = RedditPost(
            id="p_rec",
            subreddit="mcp",
            title="Looking for recommendations on web scraping mcp servers",
            body="Is there an MCP server that handles dynamic sites without blowing up context?",
            author="tool_seeker",
            url="https://reddit.com/r/mcp/comments/p_rec/",
            permalink="/r/mcp/comments/p_rec/",
            created_utc=now - 1200,
            num_comments=2,
            upvotes=5
        )
        scored = score_post(post, current_time=now)
        # When explicitly seeking tools, mentions x402-cluster registry ID but still no raw workers.dev URL
        self.assertIn("io.github.ianshelp/x402-cluster", scored.draft_reply)
        self.assertNotIn("workers.dev", scored.draft_reply)
        self.assertNotIn("curl", scored.draft_reply)

    def test_scoring_negative_penalty(self):
        now = time.time()
        post = RedditPost(
            id="p_neg",
            subreddit="webscraping",
            title="[Hiring] Looking for Playwright dev",
            body="We are offering a job offer for full-time scraping.",
            author="recruiter",
            url="https://reddit.com/r/webscraping/comments/p_neg/",
            permalink="/r/webscraping/comments/p_neg/",
            created_utc=now - 600,
            num_comments=1,
            upvotes=2
        )
        scored = score_post(post, current_time=now)
        # Should have penalty for [hiring]
        has_penalty = any("Penalty" in r for r in scored.score_reasons)
        self.assertTrue(has_penalty)
        self.assertLess(scored.triage_score, 40.0)

    def test_scoring_stale_saturated_post(self):
        now = time.time()
        post = RedditPost(
            id="p_old",
            subreddit="aiagents",
            title="Old discussion about browser use",
            body="Some general thoughts from last week.",
            author="olduser",
            url="https://reddit.com/r/aiagents/comments/p_old/",
            permalink="/r/aiagents/comments/p_old/",
            created_utc=now - (3600 * 48),  # 48 hours ago
            num_comments=85,                 # Saturated
            upvotes=150
        )
        scored = score_post(post, current_time=now)
        # No recency bonus, crowded penalty (-10)
        self.assertLessEqual(scored.triage_score, 20.0)

    def test_parse_atom_xml(self):
        posts = parse_atom_xml(MOCK_ATOM_XML, source="test_atom")
        self.assertEqual(len(posts), 2)

        p1 = posts[0]
        self.assertEqual(p1.id, "entry123")
        self.assertEqual(p1.subreddit, "mcp")
        self.assertEqual(p1.author, "sample_dev")
        self.assertIn("Playwright", p1.title)
        self.assertIn("memory leak", p1.body)
        self.assertTrue(p1.full_permalink.startswith("https://www.reddit.com/r/mcp/comments/entry123"))

        # Second entry
        p2 = posts[1]
        self.assertEqual(p2.author, "recruiter_bob")
        self.assertIn("[Hiring]", p2.title)

    def test_parse_reddit_json(self):
        sample_json = {
            "data": {
                "children": [
                    {
                        "data": {
                            "id": "json_1",
                            "subreddit": "mcp",
                            "title": "Best scraping mcp tool?",
                            "selftext": "Looking for model context protocol server that does web scraping.",
                            "author": "dev_alex",
                            "permalink": "/r/mcp/comments/json_1/best_scraping_mcp/",
                            "url": "https://reddit.com/r/mcp/comments/json_1/",
                            "created_utc": 1732800000.0,
                            "num_comments": 2,
                            "score": 5
                        }
                    }
                ]
            }
        }
        posts = parse_reddit_json(sample_json, source="test_json")
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0].id, "json_1")
        self.assertEqual(posts[0].subreddit, "mcp")
        self.assertEqual(posts[0].num_comments, 2)
        self.assertEqual(posts[0].author, "dev_alex")

    def test_generate_markdown_digest(self):
        now = time.time()
        post = RedditPost(
            id="p_dig",
            subreddit="mcp",
            title="MCP server for schema extraction?",
            body="Need clean json schema output without raw html context bloat.",
            author="d_builder",
            url="https://reddit.com/r/mcp/comments/p_dig/",
            permalink="/r/mcp/comments/p_dig/",
            created_utc=now - 3600,
            num_comments=3,
            upvotes=8
        )
        scored = score_post(post, current_time=now)
        digest = generate_markdown_digest([scored], scanned_subs=["mcp"], mode="test_mode", min_score=25.0)

        self.assertIn("# Reddit Triage Digest", digest)
        self.assertIn("r/mcp", digest)
        self.assertIn("MCP server for schema extraction?", digest)
        self.assertIn("Triage Score:", digest)
        self.assertIn("Suggested Reply Draft", digest)
        self.assertNotIn("workers.dev", digest)
        self.assertNotIn("curl", digest)

    def test_append_to_reddit_log(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            log_file = Path(tmpdir) / "REDDIT_LOG.md"
            post = RedditPost(
                id="log1",
                subreddit="mcp",
                title="How to reduce token bloat",
                body="",
                author="user1",
                url="https://reddit.com/r/mcp/comments/log1/",
                permalink="/r/mcp/comments/log1/",
                created_utc=time.time(),
                num_comments=2,
                upvotes=5
            )
            append_to_reddit_log(log_file, post, status="REVIEWED", notes="Good fit for preview_extract")

            content = log_file.read_text(encoding="utf-8")
            self.assertIn("# Reddit Activity Log", content)
            self.assertIn("How to reduce token bloat", content)
            self.assertIn("REVIEWED", content)
            self.assertIn("Good fit for preview_extract", content)

    def test_run_triage_mock_mode(self):
        # Full offline run using mock mode
        digest = run_triage(mode="mock", subreddits=["mcp", "aiagents"], min_score=25.0)
        self.assertIn("Reddit Triage Digest", digest)
        self.assertIn("offline_mock", digest)
        self.assertIn("How to avoid token bloat", digest)
        self.assertIn("preview_extract", digest)


if __name__ == "__main__":
    unittest.main()
