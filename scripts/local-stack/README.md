# Local stack: the whole app on this machine, no production contact

Sign-in, receipt issuing, the student's pad, the teacher's live view and co-writing need a signed-in teacher, a
receipt stored on a server and a Durable Object room. This folder runs all of that locally, so they can be
checked in real browsers without touching the production Supabase project, which holds real teachers' and
students' data.

Three parts, started together:

| Part | What it is |
| --- | --- |
| Pretend Supabase (`pretend-supabase/`) | An HTTP server in memory: Auth, PostgREST and Storage as this app uses them |
| Local Worker | `worker/` under `wrangler dev --local`, with a configuration and a variables file written by `stack.mjs` |
| Client build | The repository's Vite build with `VITE_SUPABASE_URL` set to the pretend server |

## Run it

All commands from the repository root.

```bash
node tests/e2e/local-live.mjs            # the live-pad scenario: builds, starts, runs in Chrome, stops (about 15 s)
node scripts/local-stack/selftest.mjs    # the pretend server against supabase-js, the Worker's other routes, the migrations
node scripts/local-stack/stack.mjs       # start by hand and keep running; Ctrl-C stops everything
```

By hand, open the printed address, press 「Google 로그인」 and pick `teacher@local.test` on the practice account
page (it is served by the pretend server, not by Google). One case is already there: 사례 › 「이어서 보기」 opens
it at R with a 5-choice item that has a figure. Options: `--watch` (the Worker restarts when a file under
`worker/` or `src/` changes), `--rebuild`, `--slot=0|1|2`, `--no-case`.

## Ports

Only 8801–8809, three per stack. The first free slot is taken, so up to three stacks can run at once; a fourth
waits up to three minutes for one (`waitForSlotMs`).

| Slot | Worker (the app) | Pretend Supabase | wrangler inspector |
| --- | --- | --- | --- |
| 0 | 8801 | 8802 | 8803 |
| 1 | 8804 | 8805 | 8806 |
| 2 | 8807 | 8808 | 8809 |

`stack.origin` and `stack.supabaseUrl` hold the addresses of the slot a script was given; do not hard-code them.

## A Playwright script against it

`tests/e2e/local-helpers.mjs` has the reusable parts; `tests/e2e/local-live.mjs` is the worked example.

```js
import * as h from './local-helpers.mjs';

const stack = await h.startStack();                       // build (reused when no input changed) + start + isolation check
const browser = await h.launchBrowser();                  // headless Chrome
try {
  const seeded = h.seedCase(stack);                       // a case at R with a 5-choice item that has a figure
  const teacher = await h.signInTeacher(stack, browser);  // context that already holds a session
  await h.openTeacherApp(stack, teacher);
  await h.openCase(teacher.page, seeded);
  const receipt = await h.issueReceipt(stack, teacher.page);            // { id, shareToken, shareUrl, row }
  const student = await h.newStudentContext(stack, browser, { viewport: h.VIEWPORTS.phone });
  await h.openStudentReceipt(student.page, receipt.shareUrl);
  await h.openTeacherLive(teacher.page, receipt);
  await h.drawStroke(student.page, { points: [[300, 330], [700, 330]] });   // paper units
  await h.waitForInk(teacher.page, { rect: [280, 300, 720, 360] });
  await h.shot(stack, student.page, 'phone-pad');         // PNG under .build/run-<port>/shots/
} finally {
  await browser.close();
  await stack.stop();                                     // always: stops wrangler, workerd and the pretend server
}
process.exit(0);
```

The helpers, with details in the file's comments:

- `startStack`, `stopStack`, `launchBrowser`, `VIEWPORTS` (phone 390×844, tablet 820×1180, desktop 1440×900),
  `SELECTORS` (every selector the helpers use, in one place for when the markup changes).
- `signInTeacher(stack, browser, { user, viewport })`, `user` being `'teacher'` (approved), `'master'` or
  `'pending'`, and `newStudentContext(stack, browser, { viewport })`. With `outside: 'block'` the one other
  outside request of the pages, the Pretendard stylesheet from cdn.jsdelivr.net, stays on this machine too:
  the run no longer depends on the network, but text is drawn in the system font. Leave it out when a
  screenshot should look like production.
- Teacher: `openTeacherApp`, `openCase`, `issueReceipt` (`{ revealAnswers: true }` for 「학생에게 정답 바로
  공개」), `closeReceiptDialog`, `openTeacherLive` (from the issuing window, or from 제출함 once it is closed),
  `closeTeacherLive`. Student: `openStudentReceipt`, `pickChoice`, `submitAnswer`.
- Pad: `drawStroke(page, { item, points, pages })` draws with the mouse at paper coordinates (x 0..1000, y
  0..600 per page; it scrolls the stroke into view and refuses a point that a toolbar covers), `inkAt` and
  `waitForInk` count dark, red (teacher pen) and blue pixels in a paper rectangle of a pad canvas, `showPaper`
  scrolls a paper point to the middle of the screen before a screenshot.
- Without a browser: `issueReceiptByApi`, `readWorkspace` (the room as the teacher sees it: strokes with points
  and author, answer, submissions), `readPublicReceipt`.
- Evidence: `shot`, `pageErrors(stack)`, `supabaseCoRequests(stack)`, and per context `net.consoleErrors`,
  `net.dialogs`, `net.external`.

## Seed data

Every start is empty except three practice accounts: `teacher@local.test` (approved), `master@local.test`,
`pending@local.test` (`stack.users`).

- `seedCase(stack, options)` saves a case for the teacher, opened at R with one finished item: stem, a (가)(나)
  box, a right-triangle figure and ①~⑤ with ③ as the answer (`variantItem(overrides)` in `fixtures.mjs`; pass
  `items` for your own).
- `seedOldInk(stack, session, { receipt, strokes })` with `inkStroke({ points, author })` gives a pad ink from
  an earlier day, by the student or the teacher. Use it on a receipt from `issueReceiptByApi`, before anyone
  opens it.
- Anything else: `stack.supabase.seed(table, rows)` inserts rows the way the database would (defaults, checks,
  keys, foreign keys), `stack.supabase.rows(table, filter)` reads them back, `stack.supabase.addUser({ email,
  role })` adds an account, `stack.supabase.auth.createSession(userId)` signs it in.

## Why it cannot reach production

- The client build never reads the repository's `.env.local`: `vite.local.config.mjs` moves Vite's env directory
  to an empty folder under `.build/`, and the two `VITE_` values are set by `stack.mjs`. After each build the
  output is scanned: it must contain the pretend server's address and no `*.supabase.co` address.
- wrangler is given `--config` and `--env-file` in a run directory of its own (`.build/run-<port>/`) and runs
  with that directory as its working directory, so it never looks at the repository's `.dev.vars`, `.env.local`
  or `wrangler.jsonc` variables. The Worker's variables are the six in `workerVars()` of `stack.mjs`, all dummy
  values. There is no AI key and the ATIMATH link is off.
- Every start runs `proveIsolation`: wrangler reported exactly that variables file and exactly those bindings,
  the Worker's own Content-Security-Policy names the pretend server as its Supabase, `/api/health` reports
  `env: local-stack` with no AI key, and its calls arrive at the pretend server with the dummy keys.
- The pretend server refuses and counts any request that carries another API key (`stack.supabase.refused`).
- Browser contexts made by the helpers count requests to hosts ending in `supabase.co` and abort them.
- Room state (`--persist-to`), wrangler's temporary files and its login directory are all under
  `.build/run-<port>/`; the repository's `.wrangler/` and `dist/` are not touched. wrangler's own outside
  calls (telemetry, update check, sample `request.cf` data) are switched off.

## What the pretend server does not reproduce

Be plain about these when a result depends on them.

- **It is not Postgres.** Tables, columns, defaults, NOT NULL, checks, keys, foreign keys, the delete triggers
  and row level security are written out by hand in `pretend-supabase/schema.mjs` from the ten migrations. A
  new migration is not picked up: that file has to be edited too (the self-test compares its tables and columns
  with `supabase/migrations` and fails when they differ). A request that names a column the tables do not have
  gets PostgREST's error and is listed in `stack.supabase.unknownColumns`; the scenario fails on it, because
  in production it would need a migration. There are no transactions across requests, no indexes, no real
  SQL; text comparison and ordering are JavaScript's.
- **PostgREST is a subset**: the filters `eq neq gt gte lt lte like ilike in is` with `not.` and `and`/`or`
  trees, select lists with one level of embedding (`cases` → `case_followups` only), `order`, `limit`,
  `offset`, insert, upsert (`on_conflict`, `Prefer: resolution=…`), update, delete, single-object answers.
  No JSON-path selects, no `count`, no range headers, no full-text or array operators. Anything outside the
  subset is answered with an error and listed in `stack.supabase.unhandled`.
- **Database functions** are rewritten in JavaScript (`rpc.mjs`) for the six the Worker calls.
- **Auth** is practice accounts only. Tokens are looked up, not verified as JWTs. There is no Google, no mail
  (magic links are refused), no sign-up, no password, no MFA. 「Google 로그인」 leads to a local account page.
- **Storage** keeps the photo bucket's objects in memory, for the Worker's service role only.
- **Realtime, Edge Functions and the ATIMATH link** do not exist here. The Worker has the link switched off.
- **AI** is not available: no provider key exists, so every AI route asks for a personal API key (402) and
  nothing is sent anywhere. Seed finished items instead.
- **Cloudflare itself**: this is workerd under wrangler, not the edge. No Vercel rewrite in front
  (`re.atimath.app`), plain http and ws, no cron trigger, one machine. Every browser shares one address, so
  the Worker's per-address limits (60 receipt loads and 30 pad connections a minute) apply to a whole run.
- **Timing**: everything answers in a millisecond. Slow networks, dropped sockets and Supabase outages are
  not simulated.
- **Input** in the helpers is a mouse. Pen and touch (펜 전용, palm rejection, pinch) are not driven.
- All data lives in memory and in `.build/run-<port>/state`; both start empty on every start.

## Generated files

Everything is under `scripts/local-stack/.build/` (git-ignored): `client-<port>/` (the build, reused while no
file under `src/`, `public/` or the build configuration changes), `run-<port>/` with `wrangler.jsonc`,
`worker.vars`, `wrangler.log`, `snapshot/` (the copy of `worker/` and `src/` the Worker runs from, taken at
start so that an edit made during a run does not restart it), `state/`, `shots/` and, after the scenario,
`pretend-requests.json` (every request the pretend server received). `.build/` can be deleted whenever no
stack is running.

## When something is off

- "no free slot": three stacks are running (`ps -ax | grep local-stack`), or another program holds the ports.
  A stack that was killed with `kill -9` leaves wrangler behind; the next start of any stack stops it.
- A build or the Worker failing right after someone edited a source file is retried twice, 20 s apart.
- Playwright is looked for as `playwright` and in `/opt/homebrew/lib/node_modules`; set `PLAYWRIGHT_PATH`
  otherwise. The browser is the installed Chrome (`channel: 'chrome'`), headless.
