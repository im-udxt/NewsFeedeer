# NewsFeedeer

An autonomous tech news engine. It reads the feeds you never have time for, decides what is actually worth your attention, and sends you a short spoken-style WhatsApp briefing about it.

No dashboard. No links to click. No digest of fifty headlines. Just a message that tells you the thing, the way a well-read friend would.

## What it does

Every couple of hours it:

1. Polls 35 curated tech sources covering AI research, silicon, systems, security, infrastructure and science.
2. Drops anything it has already seen, using canonical URL and title hashing.
3. Scores what is left with a heuristic pass that kills deals, listicles, rumours, puzzle answers and engagement bait outright.
4. Groups the same story reported by several outlets into one item, so you hear about it once.
5. Pulls the full article text and asks a local model to judge how significant it really is.
6. Writes a briefing with a larger local model, strictly grounded in the article text.
7. Verifies that briefing against the source before anything is sent.
8. Sends it to one WhatsApp number through a self-hosted OpenWA gateway.

Everything runs locally. No cloud LLM, no API keys for inference, no article content leaving the machine.

## How it avoids hallucinating

This was the main design constraint, so the writing path has four independent guards:

- **Deterministic decoding.** Temperature 0, fixed seed, thinking disabled, JSON schema enforced by the runtime.
- **Grounded prompting.** The model only ever sees one article and is told that anything not in that text does not exist.
- **A deterministic grounding checker.** Every number, proper noun, acronym and quoted span in the generated briefing is checked against the source text. A fabricated benchmark figure, price or company name fails this check. It is plain string matching, so it cannot itself hallucinate.
- **A model verifier with a precision filter.** A second pass lists claims it thinks are unsupported. Because that verifier over-flags paraphrases, each flagged claim is then confirmed programmatically against the source, and false positives are discarded before they count.

If a briefing fails, it is rewritten once with the specific failures fed back. If it fails again, the item is dropped rather than sent. Silence is preferred over a confident wrong answer.

## How it avoids spamming you

- A heuristic score threshold before any model runs.
- A significance rubric where 7 out of 10 is the bar and most things score 4 to 6.
- Per run pacing rather than a daily cap. Anything above the per run limit waits in the queue and goes out on the next cycle, so volume is smoothed but nothing is blocked.
- Quiet hours, 19:00 to 06:00 by default. Nothing arrives overnight, but nothing is lost either. See below.
- On a fresh install the first run marks the existing backlog as seen instead of sending three days of history at you.

Items above the per run limit are never discarded. They stay queued or unseen and go out on a later cycle. The significance bar is what controls volume, not a counter.

## Quiet hours without missing anything

During quiet hours the engine still polls, judges and writes. It just does not send. Finished briefings go into a queue, and the first run after the window opens delivers them oldest and most significant first, up to `QUEUE_FLUSH_PER_RUN`, with the remainder following on later runs.

Two details make this work rather than simply postponing the problem:

- Relative times are rendered at send time, not write time, so something written at 23:00 and delivered at 06:00 says seven hours ago rather than one minute ago.
- Queued briefings expire after `QUEUE_MAX_AGE_HOURS`, so a long outage or an unusually busy night cannot flood you with stale news the next morning.

`npm run status` shows the queue, how long each item has been held, and whether the engine is currently holding or delivering.

## Requirements

- Node 22 or newer
- [Ollama](https://ollama.com) with `qwen3:4b` and `qwen3:8b`
- A running [OpenWA](https://github.com/rmyndharis/OpenWA) gateway
- A WhatsApp account to send from

## Setup

```bash
git clone https://github.com/im-udittt/NewsFeedeer.git
cd NewsFeedeer
npm install
cp .env.example .env
```

Edit `.env` and set at least `OPENWA_API_KEY`, `WHATSAPP_FROM` and `WHATSAPP_TO`.

Start the gateway:

```bash
OPENWA_API_KEY=your-key docker compose -f deploy/openwa-compose.yml up -d
```

Link the sending account, then check everything:

```bash
npm run build
npm run login
npm run doctor
```

See what it would send without sending it:

```bash
npm run dry
```

Run it for real, once:

```bash
npm run once
```

Run it on a schedule:

```bash
npm start
```

## Keeping Ollama off your RAM

The engine treats Ollama as an on-demand resource rather than a service.

If Ollama is not running when a cycle starts, the engine starts it, and stops it again when the cycle finishes. If Ollama was already running, for example because you use it yourself, the engine leaves the server alone and only unloads its own models afterwards.

It also never holds two models in memory at once. Before switching from the judge model to the writer model it evicts the first and waits for the memory to actually be released, which matters on machines where both models together would not fit.

Between cycles the resident footprint is zero. Set `OLLAMA_MANAGE_LIFECYCLE=false` if you would rather manage it yourself.

## Commands

| Command | What it does |
| --- | --- |
| `npm run once` | Run the pipeline once |
| `npm run dry` | Run it but print the messages instead of sending |
| `npm start` | Run continuously on the schedule |
| `npm run doctor` | Check config, models, gateway and session |
| `npm run login` | Create the session and print a QR to scan |
| `npm run status` | Session state, totals and recent sends |
| `npm run seed` | Mark the current backlog as seen without sending |
| `npm test` | Run the test suite |

## Configuration

All configuration is environment variables, validated at startup. See `.env.example` for the full set. The ones worth knowing:

| Variable | Default | Meaning |
| --- | --- | --- |
| `MIN_SIGNIFICANCE` | `7.0` | Bar for sending, out of 10. Raise it for less noise. |
| `MAX_MESSAGES_PER_DAY` | `0` | Rolling 24 hour cap. `0` means unlimited, which is the default. |
| `MAX_MESSAGES_PER_RUN` | `6` | How many new briefings one cycle will write. The rest queue for the next cycle. |
| `MIN_GROUNDING_SCORE` | `0.8` | Grounding bar below which a briefing is rewritten or dropped |
| `SCHEDULE_CRON` | `0 */2 * * *` | Polling cadence |
| `QUIET_HOURS_START` / `END` | `19` / `6` | Local hours during which briefings are queued instead of sent. Wraps over midnight. |
| `QUEUE_FLUSH_PER_RUN` | `6` | How many held briefings to release per run once the window opens |
| `QUEUE_MAX_AGE_HOURS` | `36` | Queued briefings older than this are dropped rather than delivered late |
| `OLLAMA_WRITER_MODEL` | `qwen3:8b` | The model that writes briefings |
| `OLLAMA_JUDGE_MODEL` | `qwen3:4b` | The cheaper model that scores significance |

## Deploying to a Mac

```bash
cp deploy/.env.mac.example .env
./deploy/install-mac.sh
```

This checks prerequisites, builds, pulls the models, installs a launchd agent that starts at login and restarts on crash, and runs at low IO priority so it stays out of your way. It prints the commands for logs, status, start and stop when it finishes.

On a machine with 8 GB of unified memory, run `qwen3:4b` for both the judge and the writer, which is what `deploy/.env.mac.example` does. A 7B or larger writer will swap, and quality on this task is close enough that it is not worth it. The installer refuses to continue if it finds a large writer model configured on a small machine.

The engine also shares the machine politely. It only ever unloads models it loaded itself, so anything you have running in Ollama for your own work is left alone.

## Sources

35 feeds across arXiv, OpenAI, DeepMind, Google Research, Meta Engineering, Microsoft Research, BAIR, Hugging Face, NVIDIA, TechCrunch, The Verge, Ars Technica, MIT Technology Review, The Register, Tom's Hardware, Phoronix, Hacker News, GitHub, InfoQ, Krebs, BleepingComputer, Project Zero, AWS, Cloudflare, Kubernetes, Apple, Quanta, Nature and NASA.

Edit `src/ingest/feeds.ts` to change them. Each source carries a weight and a topic set that feed into scoring.

## Licence

MIT
