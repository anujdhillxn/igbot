# Local review workflow

Open `/monitor` and pick an account. Its persona and schedule are stored on the account's MongoDB document; save the persona before starting a run.

## Runs

Each run gives Claude the account's browser and only the tools that run needs. Start one with its button, or let the schedule start it.

| Run | What it does | Touches Instagram? |
|---|---|---|
| **Find posts** | Saves memes/reels to the queue (all carousel slides, up to 10). Sometimes asks Claude for a modified version of one image: same premise, different punchline. | No |
| **Draft comments** | Writes up to 5 comment drafts: on posts from similar accounts, in the home feed, and replies to comments on the account's own posts. | No; each is posted only when you approve it |
| **Find accounts** | Suggests up to 3 accounts with similar content, or ones a big account in the niche recently followed, with the posts it checked. | No; following stays manual |
| **Like posts** | Likes up to 10 posts that fit the persona, at most 2 per account, at a calm pace. | Yes, directly. At most 40 likes a day; liked posts are logged and never liked twice. |

**Save visible media** saves the image or reel currently open in the account's browser as a new post draft.

## Schedule

Each run type has a standard 5-field cron string (minute hour day month weekday, server-local time), set under **Schedule** in the monitor. Empty is off. For example, `0 10,19 * * *` runs at 10:00 and 19:00, and `30 21 * * 1-5` runs at 21:30 on weekdays.

A due run is skipped if the account isn't running. It is also skipped if 6+ posts or 10+ comments are already waiting for review, or if the day's likes are used up. If the account is busy, the run waits up to 30 minutes for it to free up. Schedules never publish posts or comments.

## Reviewing

- **Posts:** edit the caption or remove pictures, then **Save edits**, **Approve & publish** or **Reject**.
  - **Modified version:** if a post has one, **Show modified version** switches the card to it, and Approve publishes whichever version is showing.
  - **Make a modified version** (or **Ask Claude for another modified version**) sends the first image to Claude with an optional note on what to change. Claude edits it in the background with image tools: it looks at the image, erases text (or covers it with a black or white bar, which is accepted meme style), draws new text in a matching style, crops, or adds a caption band, then checks the result. It can't generate pictures or edit video. The result replaces any earlier modified version; a failed edit shows its reason on the card. `EDIT_MODEL` picks the model (default: `GOAL_MODEL`, then sonnet).
- **Comments:** each card shows the post (and the comment being replied to). Edit the text, then **Approve & post** or **Reject**.
- **Accounts to follow:** each suggestion links its evidence posts and, when it came from a big account's follows, says which one.

Approval has no automatic retry. If a publish is interrupted or Instagram doesn't clearly confirm it, the post or comment becomes **uncertain**. Check Instagram, then use **It posted** or **Not posted — back to queue**. A server restart also marks in-flight publishes uncertain. If the run never started (for example, the Claude usage limit was hit), the draft goes straight back to pending. The `/agents/goal` API is an operator interface; don't use it to post unapproved content.

## Storage

Under `media/review/<account>/` (or `REVIEW_DIR`):

- `<thread id>/`: post drafts, their media and modified versions.
- `comments/`: comment drafts.
- `suggestions.json`: accounts to follow.
- `likes.json`: the like log.

Rejected drafts keep their metadata but their media is deleted; published files stay for history. MongoDB holds account logins, personas and schedules. The 2024 images, captions and video lists stored there are no longer read.

## Dependencies and tests

- **Sharp:** an npm dependency; does the image editing.
- **yt-dlp:** needed for streamed reels; FFmpeg too, where a download needs it. On this workstation both are in `~/.local/bin`; set `YT_DLP` to point somewhere else. The Docker image doesn't include them. Instagram changes can break downloads; a failed download is reported, never replaced with a screenshot.
- **Claude:** runs and publishing use the Claude Agent SDK, signed in on this machine.

`npm test` covers storage, approvals, modified versions (Claude stubbed) and the editing tools, comments, schedules and the monitor. It uses a temporary directory, an in-memory account collection and a stub publisher; nothing reaches MongoDB or Instagram.
