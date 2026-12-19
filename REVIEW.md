# Local review workflow

Open `/monitor` and pick an account. Its persona and schedule are stored on the account's MongoDB document; save the persona before starting a run.

## Runs

Each run gives Claude the account's browser and only the tools that run needs. Start one with its button, or let the schedule start it.

| Run | What it does | Touches Instagram? |
|---|---|---|
| **Find posts** | Saves about 4–6 memes or reels to the queue, each picture as its own item (carousel slides separately, only the ones worth reposting). Sometimes asks Claude for a modified version of one image: same premise, different punchline. | No |
| **Draft comments** | Writes up to 5 comment drafts: on posts from similar accounts, in the home feed, and replies to comments on the account's own posts. | No; each is posted only when you approve it |
| **Find accounts** | Suggests up to 3 accounts with similar content, or ones a big account in the niche recently followed, with the posts it checked. | No; you click Follow on the ones you want |
| **Like posts** | Likes up to 10 posts that fit the persona, at most 2 per account, at a calm pace. | Yes, directly. At most 40 likes a day; liked posts are logged and never liked twice. |

**Save open post** saves the picture or reel showing in the account's browser as a new item. In a carousel, go to each slide you want and save it. A picture already in the queue isn't saved twice.

## Schedule

Each run type has a standard 5-field cron string (minute hour day month weekday, server-local time), set under **Schedule** in the monitor. Empty is off. For example, `0 10,19 * * *` runs at 10:00 and 19:00, and `30 21 * * 1-5` runs at 21:30 on weekdays.

A due run is skipped if the account isn't running. It is also skipped if 20+ pictures or 10+ comments are already waiting for review, or if the day's likes are used up. If the account is busy, the run waits up to 30 minutes for it to free up. Schedules never publish posts or comments.

## Reviewing

- **Posts:** the queue holds single pictures and reels. To post, **Add to post** the ones you want, from any source posts (**Add all from this post** takes every saved slide of one post). The **New post** box at the top shows them in order: move them with ◀ ▶, take one out with ✕, write the caption, then **Post it** or **Post these N together**. Several items go out as one carousel (up to 10); one reel goes out as a reel. **Reject** drops an item.
  - **Modified version:** if an item has one, **Show modified version** switches its card to it, and the post uses whichever version is showing.
  - **Make a modified version** (or **Ask Claude for another modified version**) sends the first image to Claude with an optional note on what to change. Claude edits it in the background with image tools: it looks at the image, erases text (or covers it with a black or white bar, which is accepted meme style), draws new text in a matching style, crops, or adds a caption band, then checks the result. If the original has a creator's watermark, Claude replaces it with this account's handle in the same spot and style. It can't generate pictures or edit video. The result replaces any earlier modified version; a failed edit shows its reason on the card. `EDIT_MODEL` picks the model (default: `GOAL_MODEL`, then sonnet).
- **Comments:** each card shows the post (and the comment being replied to). Edit the text, then **Approve & post** or **Reject**.
- **Accounts to follow:** each suggestion links its evidence posts and, when it came from a big account's follows, says which one. **Follow** opens the profile in the account's browser and clicks Follow (the account must be running and idle); **Dismiss** drops it. Followed and dismissed accounts are remembered and never suggested again; **show done** lists them.

Approval has no automatic retry. If a publish is interrupted or Instagram doesn't clearly confirm it, the post or comment becomes **uncertain**. Check Instagram, then use **It posted** or **Not posted — back to queue**; for a carousel, answering on one item settles all of its items. A server restart also marks in-flight publishes uncertain. If the run never started (for example, the Claude usage limit was hit), the draft goes straight back to pending. The `/agents/goal` API is an operator interface; don't use it to post unapproved content.

## Storage

Under `media/review/<account>/` (or `REVIEW_DIR`):

- `<item id>/`: one saved picture or reel, its modified version, and, once posted, which post it went out in.
- `comments/`: comment drafts.
- `suggestions.json`: accounts to follow, and which were followed or dismissed.
- `likes.json`: the like log.

Rejected drafts keep their metadata but their media is deleted; published files stay for history. MongoDB holds account logins, personas and schedules. The 2024 images, captions and video lists stored there are no longer read.

## Dependencies and tests

- **Sharp:** an npm dependency; does the image editing.
- **yt-dlp:** needed for streamed reels; FFmpeg too, where a download needs it. On this workstation both are in `~/.local/bin`; set `YT_DLP` to point somewhere else. The Docker image doesn't include them. Instagram changes can break downloads; a failed download is reported, never replaced with a screenshot.
- **Claude:** runs and publishing use the Claude Agent SDK, signed in on this machine.

`npm test` covers storage, approvals, modified versions (Claude stubbed) and the editing tools, comments, schedules and the monitor. It uses a temporary directory, an in-memory account collection and a stub publisher; nothing reaches MongoDB or Instagram.
