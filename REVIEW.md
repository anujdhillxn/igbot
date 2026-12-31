# Local review workflow

Open `/monitor` and pick an account. Its persona and schedule are stored on the account's MongoDB document; save the persona before starting a run.

## Runs

Each run gives Claude the account's browser and only the tools that run needs. Start one with its button, or let the schedule start it.

| Run | What it does | Touches Instagram? |
|---|---|---|
| **Find posts** | Saves memes or reels, up to 6 a run, to the queue, each picture as its own item (carousel slides separately, only the ones worth reposting). Every saved item also gets a modified version in the background (see Reviewing): same premise, different punchline. | No |
| **Draft comments** | Writes comment drafts, up to 5 a run: on posts from similar accounts, in the home feed, and replies to comments on the account's own posts. It likes the posts it looks at, up to 10 a run and 2 per account; liked posts are logged and never liked twice. | Likes, yes. Comments, no: each is posted by **Post comments**, after you approve it or with auto comment on |
| **Find accounts** | Suggests accounts, up to 3 a run, with similar content, or ones a big account in the niche recently followed, with the posts it checked. | No; you click Follow on the ones you want |
| **Post carousel** | Posts one carousel of the oldest approved pictures and reels: a random number from 5 to 10, in the order they were approved, each in the version you approved. The caption is the first item's caption. | Yes: only what you approved |
| **Post comments** | Posts up to 5 approved comments, oldest approval first, one at a time. | Yes: only what you approved |

**Limits** (Settings → Limits): finding posts, comments or accounts stops once this many are already waiting for your approval (20, 10 and 30 by default), also in the middle of a run and when started by button.

**Already posted?** Every saved picture gets a fingerprint. A new one isn't saved if the account already has the same meme, whether posted, waiting, being posted or rejected, even when a repost resized, re-compressed, brightened or re-watermarked it. Find posts is told why and looks for another one. The same template with a different punchline still counts as a new meme. Rejected items keep their fingerprint after their files are deleted. Reels are only caught when the file is identical. Memes posted outside igbot aren't known.

## Schedule

Each run type has a standard 5-field cron string (minute hour day month weekday, server-local time), set under **Schedule** in the monitor. Empty is off. For example, `0 10,19 * * *` runs at 10:00 and 19:00, and `30 21 * * 1-5` runs at 21:30 on weekdays.

A due run is skipped if the account isn't running. It is also skipped if the account's limit of things waiting for approval is reached, or the day's posts or comments are used up. **Post carousel** is skipped with fewer than 5 approved pictures, and **Post comments** with none approved. If the account is busy or has jobs waiting, the run waits up to 30 minutes for it to free up, then joins the job queue. Only the two posting runs publish, and only what you approved unless auto-publishing is on.

**Auto-publish** (Settings) has:

- **Auto post** and **Auto comment** (off by default; 1 post and 20 comments a day): the posting runs, scheduled or by button, also take drafts you haven't approved. Approved ones still go first, then the oldest waiting. A picture goes out as its modified version if it has one (one still being made is waited for), otherwise as the original, with the suggested caption. Drafts sent this way don't count as your decisions, so runs, notes and stats don't learn from them. While on, the daily number covers everything the run sends; a post is one carousel. While off, there is no daily number and only what you approved goes out.
- **Likes** (40 a day): the most Draft comments may like. There is no separate likes run, so while enough comments wait for approval to stop Draft comments, nothing is liked either. 0 turns likes off.

A day is the calendar day, server time.

## When an account needs you

A security check, a logged-out account, or anything a run hands over marks the account **needs you**. Nothing runs on it until that's sorted. igbot checks idle accounts for this every 15 seconds. It sends a desktop notification, and the igbot Android app (in pc-remote) sends a phone one at its next check, about every 15 minutes on the same Wi-Fi. A login or security check that gets passed is noticed by itself; for anything else, press **It's sorted** in the live view. It waits as long as it takes.

## Job queue

Everything that uses an account's browser goes into that account's job queue and runs one at a time, in order, once the account is idle: every run, each post and comment the posting runs send out, and **Follow**. Nothing waits for you to click again. The queue shows under the run buttons: the running job, then the waiting ones. **✕** takes a waiting job out, and its post or comment stays approved for a later run. A running job can't be taken out; **Stop** ends it and drops everything still waiting. The queue is kept in memory, so after a server restart, queued posts and comments are simply approved again.

## Reviewing

- **Posts:** the queue holds single pictures and reels. Edit the caption if you like, then **Approve** or **Reject**. Approving only marks the item; **Post carousel** posts approved items later, on its own schedule (see Runs). **Unapprove** takes an approved item back until it is posted. What needs you is listed first, then what is approved.
  - **Modified version:** if an item has one, **Show modified version** switches its card to it, and approving picks whichever version is showing.
  - **Make a modified version** (or **Ask Claude for another modified version**) sends the picture or reel to Claude with an optional note on what to change. Every item Find posts saves gets one automatically; at most two edits run at a time. Claude edits it in the background with image tools: it looks at the image, covers the old text with a plain box (a black or white bar, which is accepted meme style, or the colour around it), draws new text in a matching style, crops, or adds a caption band, then checks the result. If the original has a creator's watermark, Claude covers it with a small box and writes this account's handle in the same spot and style. It can't generate pictures. **Reels:** Claude edits one frame and checks it against frames from across the reel; the same boxes, text, crop and bands then go on every frame with ffmpeg, and the audio stays as it is. Only text that stays put for the whole reel (a caption bar, a watermark) can change: Claude gives up on subtitles, captions that change partway, or jokes that live in the audio. The result replaces any earlier modified version; a failed edit shows its reason on the card.
- **Comments:** each card shows the post (and the comment being replied to). Edit the text, then **Approve** or **Reject**. Approved comments go out with **Post comments**; **Unapprove** takes one back until then.
- **Accounts to follow:** each suggestion links its evidence posts and, when it came from a big account's follows, says which one. **Follow** queues a job that opens the profile in the account's browser and clicks Follow; **Dismiss** drops it. Followed and dismissed accounts are remembered and never suggested again; **show done** lists them.

Runs learn from what you decided for that account. Each run is shown your recent decisions, up to 15 of each kind: for find posts, posts and their captions plus rejected items; for draft comments, approved and rejected comments; for find accounts, followed and dismissed accounts. If you rewrote a caption or comment before approving it, both versions are kept, and the run is told to write like your version.

Each account also keeps **notes**: what Claude has learned from all of your decisions, not just the recent ones. They're under **Settings**, below the persona. Every request for a modified version counts too: what you asked for, what Claude made, and whether you posted it, so asking again and again teaches it what keeps missing. Claude rewrites the notes once 10 new decisions have piled up (checked every 10 minutes), or right away with **Update from my decisions**. Runs and image edits follow them. Edit them freely: Claude is told your lines take priority. Asking for another modified version of the same picture also shows Claude the versions it already made there, so it tries something different. `NOTES_MODEL` picks the model (default: `GOAL_MODEL`, then sonnet).

A publish has no automatic retry. If it is interrupted or Instagram doesn't clearly confirm it, the post or comment becomes **uncertain**. Check Instagram, then use **It posted** or **Not posted — post it later** (it stays approved and goes out with a later run); for a carousel, answering on one item settles all of its items. A server restart also marks in-flight publishes uncertain. If the publish never started (for example, the Claude usage limit was hit), the drafts simply stay approved. The `/agents/goal` API is an operator interface; don't use it to post unapproved content.

## Storage

Under `media/review/<account>/` (or `REVIEW_DIR`):

- `<item id>/`: one saved picture or reel, its modified version, and, once posted, which post it went out in.
- `comments/`: comment drafts.
- `suggestions.json`: accounts to follow, and which were followed or dismissed.
- `likes.json`: the like log.

Rejected drafts keep their metadata but their media is deleted; published files stay for history. MongoDB holds account logins, personas and schedules.

## Dependencies and tests

- **Sharp:** an npm dependency; does the image editing.
- **yt-dlp:** needed for streamed reels; FFmpeg too, where a download needs it. On this workstation both are in `~/.local/bin`; set `YT_DLP` to point somewhere else. The Docker image doesn't include them. Instagram changes can break downloads; a failed download is reported, never replaced with a screenshot.
- **Claude:** runs and publishing use the Claude Agent SDK, signed in on this machine.

`npm test` covers storage, approvals, modified versions (Claude stubbed) and the editing tools, comments, schedules and the monitor. It uses a temporary directory, an in-memory account collection and a stub publisher; nothing reaches MongoDB or Instagram.

## Models

Each job picks its model with an environment variable in `.env`; a plain name (`opus`, `sonnet`, `haiku`) runs on Claude through the machine's Claude Code login.

| Job | Variable | Default |
|---|---|---|
| Modified versions | `EDIT_MODEL` | opus |
| Find posts, draft comments, posting, operator goals | `GOAL_MODEL` | sonnet |
| Find accounts | `LIGHT_MODEL` | haiku |
| Notes | `NOTES_MODEL` | `GOAL_MODEL`, then sonnet |

`ollama:<model>` (for example `ollama:glm-5.4:cloud`) runs a job on the local Ollama server through its Anthropic-compatible API instead (`OLLAMA_URL`, default `http://localhost:11434`). Every job except notes sends pictures, so pick a model whose `ollama show` lists vision. In a side-by-side test, `deepseek-v4.1-flash` made rougher edits than Opus: boxes too big, old text peeking out.
