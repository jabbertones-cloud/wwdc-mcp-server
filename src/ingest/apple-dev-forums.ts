/**
 * Apple Developer Forums ingest — developer.apple.com/forums RSS feeds.
 *
 * Fetches public RSS feeds, parses XML with linkedom, and stores posts
 * in the apple_dev_forum_posts table.
 */

import type { Database as DatabaseType } from "better-sqlite3";
import axios from "axios";
import { DOMParser } from "linkedom";
import { recordIngest } from "../db/queries.js";

const RSS_FEEDS = [
  "https://developer.apple.com/forums/feeds/recent",
  "https://developer.apple.com/forums/feeds/tags/swiftui",
  "https://developer.apple.com/forums/feeds/tags/swift",
  "https://developer.apple.com/forums/feeds/tags/combine",
];

const MAX_ITEMS = 200;

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract a stable id from an Apple Dev Forum URL path. */
function idFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname.replace(/^\/forums\//, "").replace(/\/$/, "") || url;
  } catch {
    return url;
  }
}

interface ForumPost {
  id: string;
  title: string;
  tags: string;
  content: string;
  author: string;
  url: string;
  published_at: string;
}

async function fetchFeed(feedUrl: string): Promise<ForumPost[]> {
  try {
    const resp = await axios.get<string>(feedUrl, {
      timeout: 15000,
      responseType: "text",
      headers: { Accept: "application/rss+xml, application/xml, text/xml, */*" },
    });
    const doc = new DOMParser().parseFromString(resp.data, "text/xml") as unknown as Pick<Document, "querySelector" | "querySelectorAll">;
    const posts: ForumPost[] = [];

    doc.querySelectorAll("item").forEach((item) => {
      const title = (item.querySelector("title")?.textContent ?? "").trim();
      const link = (item.querySelector("link")?.textContent ?? "").trim() || (item.querySelector("link")?.getAttribute("href") ?? "");
      const description = (item.querySelector("description")?.textContent ?? "").trim();
      const author =
        ((item.querySelector("author")?.textContent ?? "").trim() ||
        (item.querySelector("dc\\:creator, creator")?.textContent ?? "").trim());
      const pubDate = (item.querySelector("pubDate")?.textContent ?? "").trim();

      const tags: string[] = [];
      item.querySelectorAll("category").forEach((catEl) => {
        const cat = (catEl.textContent ?? "").trim();
        if (cat) tags.push(cat);
      });

      if (!title || !link) return;

      posts.push({
        id: idFromUrl(link),
        title,
        tags: tags.join(" "),
        content: stripHtml(description).slice(0, 2000),
        author,
        url: link,
        published_at: pubDate,
      });
    });

    return posts;
  } catch {
    return [];
  }
}

export async function ingestAppleDevForums(
  db: DatabaseType,
): Promise<{ ingested: number; errors: number }> {
  let ingested = 0;
  let errors = 0;

  const seen = new Set<string>();
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO apple_dev_forum_posts
      (id, title, tags, content, author, url, published_at, updated_at)
    VALUES
      (@id, @title, @tags, @content, @author, @url, @published_at, datetime('now'))
  `);

  for (const feedUrl of RSS_FEEDS) {
    if (seen.size >= MAX_ITEMS) break;
    try {
      const posts = await fetchFeed(feedUrl);
      for (const post of posts) {
        if (seen.size >= MAX_ITEMS) break;
        if (seen.has(post.id)) continue;
        seen.add(post.id);
        try {
          upsert.run(post);
          ingested++;
        } catch {
          errors++;
        }
      }
    } catch {
      errors++;
    }
  }

  recordIngest(db, "apple-dev-forums", ingested, errors, `feeds: ${RSS_FEEDS.length}`);
  return { ingested, errors };
}
