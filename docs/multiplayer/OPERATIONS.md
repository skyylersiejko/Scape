# Running Scape online: the owner's manual

Scape's online play runs on Firebase's free plan (Spark), with no server of its own: the
database's security rules decide what each player may write. This page says what the free plan
carries, what to look at each week and each day, and what to do when something goes wrong. Its
last two sections are the staff's guides: how to handle a report and how to judge a disputed game.
Everything here is done in the Firebase console (the Scape project), on the game's staff page
(`#/admin`) or, for the prune and the sweep, with a command in `willow/`.

## The short answer

**The free plan carries about 40 players online at the same time, on average, around the clock,
and 100 at the evening's peak.** The 100 connections that may be open at once run out first: with a
peak of 2.5 times the average, that is 40 on average. Only when the peak is less than 1.4 times the
average do the month's 10 GB of downloads run out before them, at 71 players online on average:
measured, one player online for an hour downloads about 170 KB from the database.
Storage is not the limit while old matches are pruned (about 300 MB at 50 players).

As a rough picture: 40 players online on average is about 1,000 players a day who each play for
an hour.

- **Each week:** the four numbers of "The weekly check".
- **Each day:** the disputes ("Every day: the disputes").
- **Every week or two, from about 20 players online:** the prune and the presence sweep ("Pruning
  old matches").
- **When a number in the weekly check passes its mark:** read "When to think about the paid plan".

## What things cost, measured

The byte probe (`willow/test/tools/budget.probe.ts`) played the game in Chrome on the
emulators with the production rules, limits and `/config`, and counted every frame of each
page's database connection, last on 27 Dec 2026, with the clocks of online games. The numbers are what the database sends to a player
(downloads are billed, uploads are free), with the WebSocket header and the TLS record of each frame
counted as the real service would bill them. The emulator has no TLS, so that part is calculated, not
measured; the TLS handshake of a new connection (about 5 KB) is an estimate.

| What | Each player downloads |
|---|---|
| A whole casual match, with the search before it | 7.2 KB, plus 256 bytes per action. A match of 200 actions: **58 KB**. The three matches played had 212 to 284 actions and cost 61 to 80 KB |
| One move | about 255 bytes reach each player (207 of data): the move itself. The match's head (who is to act) goes up with every move, but doesn't come down again: each page works it out from the moves |
| A connection that comes back in a match | 2.3 KB, plus about 95 bytes for each move that was missed |
| A ranked result | 3.5 KB for the winner and 2.2 KB for the loser when the winner's ok carries the rating change (2.8 KB each on average); 3.9 KB for the player who applies it alone after the 3-minute window, and nothing while it waits. While a Saturday Cup is on 4.3 and 2.6 KB, with the cup's points. The start of a ranked match (queue, pairing, picks) is 7.9 KB, about the same as a casual one's |
| Entering the lobby (21 players online, 20 chat messages) | 11.5 KB as a guest, 13.3 KB as an account; 4.6 KB of it (the sign-in and the settings in `/config`, with the cup's calendar and three pieces of news) only once per connection |
| Who is online: the number on every tab of the lobby, and the list | 106 bytes per player on entering the lobby, at most 101 players, then 146 to 177 bytes per change (somebody comes, goes, searches or plays) for as long as the lobby is open. An hour in the lobby comes to about 27 KB with 20 players online, 68 KB with 50 and 135 KB with 100, on a phone as on a computer |
| A search for an opponent (counted in the match it leads to) | 1.0 KB with one other player in the queue. Of everybody in the queue it asks for one thing, whether they are there: 0.2 KB each, however many players are online |
| A lobby chat message | 242 bytes for 60 characters, 462 for 280, to each player who has the chat open |
| Opening the lobby chat (its newest 20 messages) | 3.3 KB with short messages, 7.8 KB with 280-character ones |
| A connection doing nothing | nothing (the page's keep-alive goes up, not down) |
| The own profile and another player's (20 games each) | 2.2 KB and 2.8 KB, when they are opened; within a minute nothing more |
| Leaderboard (100 rows) | 3.6 KB |
| The Saturday Cup's table | 1.1 KB with 13 players, about 4 KB with the 50 it shows at most; 110 bytes for each result that comes in while it is open |
| How many have signed up for the cup | 0.15 KB for a guest and 0.35 KB for an account when the lobby opens, on a phone each time its Play tab or its Cup tab does; then 90 bytes for each sign-up while the number is on screen |
| Friends panel with 20 friends online; a friend's message | 5.7 KB when the lobby opens; about 200 bytes |
| A challenge to a friend, from the press to the answer (counted in the same way on 29 Dec 2026) | 0.9 to 1.5 KB for the player who asks, 0.3 to 0.8 KB for the friend. Listening for challenges costs an account 75 bytes for each connection, and nothing while none comes |
| A message in a match | about 285 bytes to the opponent |

| Stored in the database | Size |
|---|---|
| A finished match | 0.4 KB plus 104 bytes per action: about 21 KB for 200 actions, and **23 KB** with its chat |
| A ranked game, besides its match | two history rows of 115 bytes, never deleted: about 25 MB a year at 50 players online. Ratings, SP, board rows are overwritten, not added |
| An account's picture, card back, purchases and achievements | under 1 KB in all, once |
| A player's sign-up and points in one Saturday Cup | about 0.15 KB |
| The lobby chat, private messages, match chat | bounded by design: the lobby keeps its last 500 messages, a pair of friends their last 100, a match its last 32 |

| Hosting (the web page itself) | Size |
|---|---|
| The start page | about 80 KB compressed: all that a first visit waits for. Willow's part comes behind it, the online part with the first online page |
| A first visit to the lobby, the start page included | about 470 KB compressed (1.3 MB unpacked) |
| Pictures in a player's first match, the board's own included | about 200 KB; later matches next to nothing; the pictures of all cards are 130 KB |
| First visits a day that fit in the free 360 MB | about 540 (page plus a first match). The desktop app uses none |
| A later visit | the page itself (under 1 KB); browsers keep the rest (below) |

## The month, at 20, 50 and 100 players online

PLAN §8.4's table again, with the measured numbers. N players online on average, all month.
How players use the game is the plan's assumption, not measured: 1.5 matches per player-hour,
half the players in the lobby, which follows who is online, 8 presence changes
per player-hour, 2 lobby posts per player-hour (60 characters) with half of the players reading,
6 private messages received an hour, 5 friends, 6 match messages from the opponent per match, one
leaderboard and one profile view an hour, a third of the matches ranked, one new connection an
hour, and 200 actions a match. `node tools/budget/budget.mjs` prints this table from
`tools/budget/measured.json`; change the assumptions at the top of `budget.mjs` to see another
month.

<!-- budget:begin -->
| Monthly download | N = 20 | N = 50 | N = 100 |
|---|---|---|---|
| Matches | 1.26 GB | 3.15 GB | 6.30 GB |
| Who is online (at most 101) | 0.24 GB | 1.50 GB | 6.02 GB |
| Lobby chat (slow mode bounds it) | 0.17 GB | 0.57 GB | 1.26 GB |
| DMs, in-match chat, friends | 0.11 GB | 0.28 GB | 0.56 GB |
| Leaderboard and profile views | 0.09 GB | 0.23 GB | 0.46 GB |
| Connections, /config, lobby entries, ranked results | 0.24 GB | 0.61 GB | 1.21 GB |
| **Total (of 10 GB)** | **2.11 GB (21 %)** | **6.35 GB (63 %)** | **15.81 GB (158 %)** |
| Per online player-hour | 146.8 KB | 176.3 KB | 219.6 KB |

| Storage, 14 days kept | N = 20 | N = 50 | N = 100 |
|---|---|---|---|
| Matches a day | 360 | 900 | 1800 |
| Matches kept by the prune | 114 MB | 285 MB | 570 MB |
| Without pruning, 1 GB after | 123 days | 49 days | 25 days |
<!-- budget:end -->

**The free month's 10 GB carries 71 players online on average.** The lobby follows everybody who is
online, up to 101 players: so its number is exact up to 100, and its list shows 50 of them.

**Compared with the plan's estimate** (PLAN §8.4): 2.1 GB at 20 players (the plan said 3.4),
6.3 GB at 50 (9.2), 15.8 GB at 100 (18 to 20). A match costs a player 58 KB, where the plan
assumed 0.1 to 0.15 MB, and is stored in 23 KB (the plan's 30 KB; D2's 120 KB was too high).

**How sure is this?** The bytes per event are measured; how often players do each thing is a
guess. A match of 150 actions instead of 200 carries 76 players, one of 300 carries 61; one
match an hour instead of 1.5 carries 80, two carry 63. The weekly check measures the real month.

**What browsers keep** (`firebase.json`): scripts and styles for a year, because a new version's have
new names; the pictures and typefaces in `public/arena`, `public/cards` and `public/fonts` for a week,
because they keep their names. A picture changed under its old name can look old for that week, so give
it a new name. The page is asked for at every visit: a new version shows at once.

### Which savings matter at which size

| Players online on average | What helps |
|---|---|
| Up to 40 | Nothing is needed: 2.1 GB at 20, 3.4 GB at 30, 4.8 GB at 40. |
| 40 to 80 | The 100 open connections are reached at the evening's peak, and no saving changes that: only the paid plan has more. The 6 GB mark is reached at about 47. Matches are half of the month, and nearly all of a match is the moves themselves, so nothing big is left to save there. The list of who is online is the next (1.5 GB at 50). The two savings the friends feature left out are small: one list of message heads for the whole page, and names taken from the lobby's list, save less than 0.1 GB a month at 50. |
| 80 to 100 | The lobby follows everybody who is online, so that its number is exact, and that part grows with the square of the players: 6.0 GB a month at 100. `LOBBY_ONLINE_LIMIT` (`src/net/presence.ts`) caps it: with 51 it is 3.1 GB, and the number stops at "50+". Even so, 100 players online on average need the paid plan. |
| Any size, in an emergency | Switch the lobby chat's readers to Nobody (see "Switching something off quickly"): its download stops at once. |
| Hosting | Not a limit at these sizes. Browsers keep the scripts and styles for a year: they have a name of their own in every version, and the page, which is asked for each time, names the new ones (`firebase.json`). |

## The weekly check

Once a week, in the Firebase console of the Scape project:

1. **Realtime Database, the Usage tab.**
   - **Connections** (the most open at once): too much when the peak is **70 or more on three
     days of the week**. At 100 new players get "servers full".
   - **Downloads** this month: too much at **6 GB in a month**, or when the pace would pass 8 GB
     (more than 2 GB after the first week, 4 GB by the 15th).
   - **Storage:** too much at **600 MB right after a prune**.
2. **Hosting, the Usage tab:** too much at **250 MB a day on three days of the week**, or 6 GB in a
   month.
3. **Authentication:** the free plan sends 150 password-reset mails and 1,000 verification mails
   a day. When players say a mail didn't come, look there first.
4. **The admin page `#/admin`:** the open reports and, every day, the disputes (below). Staff
   reach it from the lobby: the **Staff** box on its Play tab, which only moderators and admins
   see, has a **Staff page** button.
5. **The dry runs of the prune and of the sweep** (the first command of each against the real
   database in "Pruning old matches"; they write nothing):
   - the prune's lines **"Kept although old"**: the old matches it keeps, by reason. Look closer
     when a count passes **50**, or grows three weeks running ("When the kept matches grow");
   - the sweep's **rows that say online**: many more than the connections the Usage tab shows
     means rows left online by scripts. Run the sweep with `--apply`. A few rows of tabs left open
     all night are normal; they turn themselves back on.
6. **The Saturday Cup:** the clock in the lobby counts down to the coming Saturday. When `config/cups`
   has fewer than four Saturdays left, renew the calendar ("The Saturday Cup").

## When to think about the paid plan

Think about the Blaze plan (pay as you go) when **any one** of these happens (D2 §10):

- the peak of connections is 70 or more on three days of a week;
- downloads reach 6 GB in a month, or the pace would pass 8 GB;
- storage is 600 MB or more right after a prune;
- Hosting serves 250 MB a day on three days of a week, or 6 GB in a month;
- password resets come near 150 a day;
- three or more confirmed cheating cases in a month (a server could then check the moves).

What Blaze costs, as the plan's research found it in December 2026 (check Firebase's pricing
page before deciding): the same free amounts, then about $1 per GB downloaded beyond them, $5 per
GB stored beyond 1 GB, and 200,000 connections instead of 100. At 100 players online on average
that is about 3 GB a month over the free amount, so about $3 a month. A budget alert only
warns; it doesn't stop spending.

## Pruning old matches

Finished matches stay in the database until something deletes them: at 50 players online, 1 GB
is full after about six weeks. The prune command deletes old matches with their chat, in small
steps, and says how much it freed. Run it every week or two from about 20 players online, and
the presence sweep with it (below).

What it never deletes:

- a match younger than 14 days (by its last activity: a move, a claim, a dispute, a review, a
  chat message);
- a ranked match that is still running, or has no final result. A casual match without a result
  goes once it started more than a day ago (and is 14 days quiet): its players left it;
- a ranked match whose result is final but not yet applied to the ratings, or ruled but not applied;
- a match with a dispute that no admin has reviewed (a ranked one also needs its ruling);
- a match that a player's pending lock (`rk/pend`) still names;
- a match that an open report about a player names (the Reports tab): close the report, and the
  next run deletes the match;
- a match it can't read (it is listed, so you can look at it in the console).

It keeps the players' histories (`history`), the dispute records and the locks; it deletes a
match's chat (`mchat`) with it, and the chats of matches that are gone.

**On your own computer, against the emulator** (to practise; this is what it does by default),
from `willow/`:

```
node tools/prune/prune.mjs            # says what it would delete; deletes nothing
node tools/prune/prune.mjs --list     # the same, match by match, with why each kept one stays
node tools/prune/prune.mjs --apply    # deletes
```

**Against the real database.** Only you run this, with your own Google login. Copy the
database's address from the top of the Realtime Database page in the console. The access token
goes in through a pipe, never on the command line:

```
gcloud auth print-access-token | node tools/prune/prune.mjs --live --database-url <the database address>
gcloud auth print-access-token | node tools/prune/prune.mjs --live --database-url <the database address> --apply
```

The first line only says what it would delete. The second waits 10 seconds before it starts
(Ctrl-C stops it), then deletes one match at a time. Ctrl-C stops it between two matches; the same
command goes on later. `--max 200` stops after 200 matches. `--days 30` keeps 30 days instead of
14 (14 is the least it accepts). If the database refuses the token, your login lacks access to
the database: sign in again with an account that owns the project. This command was never run
against the real database while it was built (see "Not checked yet").

**The presence sweep.** The list of who is online shows every player whose row says online. The
game sets its row offline when the player leaves, but a script can leave a row online for good:
each makes the number of players online one too many, and enough of them fill everybody's list.
The sweep sets offline each row that says online and that nobody has written for 12 hours or more.
It changes only `on` and `at`, never the name or the status, and the game of a player who is really
online turns the row back on by itself about 2 seconds later (until then the player shows as
offline). Run it with the prune, from `willow/`:

```
node tools/prune/sweep.mjs            # says how many rows it would set offline; writes nothing
node tools/prune/sweep.mjs --list     # the same, row by row, with how long each said online
node tools/prune/sweep.mjs --apply    # sets them offline
```

A script that writes its rows again every few hours is never 12 hours old. If the number of players
online can't be right, add `--hours 1`, or `--hours 0` for every row that says online: whoever is
really there is back after about 2 seconds. Rows that come back all the same have a script behind
them that watches; delete those guests in the Firebase console, under Authentication (their way in
lasts up to an hour longer).

Against the real database, as for the prune:

```
gcloud auth print-access-token | node tools/prune/sweep.mjs --live --database-url <the database address>
gcloud auth print-access-token | node tools/prune/sweep.mjs --live --database-url <the database address> --apply
```

The second waits 10 seconds before it writes (Ctrl-C stops it). The sweep was never run against
the real database either.

**When the kept matches grow.** The prune's summary counts the old matches it keeps, by reason
(the lines "Kept although old"), and the weekly check looks at them. Each costs what its moves
cost: about 23 KB for an ordinary match, at most about 3.4 MB for one filled to its move budget
on purpose. Look closer when a count passes 50 (at most about 170 MB) or grows three weeks
running:

- *a dispute nobody reviewed*: review the disputes in the Disputes tab ("Every day: the
  disputes"). Each goes 14 days after its review (a ranked one after its ruling). A casual
  dispute between two guests has no record, so it never shows in the tab and the prune keeps it
  for good: whether to delete those is still your decision.
- *named by an open report about a player*: close the reports ("For the owner: how to handle a
  report").
- *still running (no final result)*: ranked matches that both players left unfinished. One whose
  two players are gone for good can be deleted by hand, with its chat, as the last step of "A
  ranked lock that doesn't go away" says; that game then changes nobody's rating.
- *named by a player's rk/pend* or *ranked, decided, not applied*: see "A ranked lock that doesn't
  go away".

## Every day: the disputes

When a player's game says the other player broke the rules, the match stops and a dispute waits
for an admin. A ranked game with a dispute counts for nobody until an admin rules, and **three
open disputes keep a player out of ranked**, even an honest player who met three sore losers in
one evening. So look at the list every day.

- **Where:** `#/admin`, the Disputes tab (admins only). It reads the newest 100 disputes and shows
  first who waits for a ruling among them, with the players the open disputes keep out of ranked
  at the top, then the open disputes, the longest waiting first, and replays each match move by
  move. The last section of this page, "For the owner: how to judge a disputed game", says how to
  decide.
- **Older disputes:** while the tab hasn't read them all, its sentences say "among the newest 100"
  and a **Load older** button stands beside them. Each press reads up to 100 more, and who waits is
  worked out again from every dispute read. Press it until it is gone: only then does the tab
  speak of every dispute ("… in all", "nobody waits for a ruling").
- **Never by hand:** don't write rulings or counters in the console. A ruling needs its log
  entry, both counters and both pair markers in one update, which the tab writes.

## Reports

Players report messages, names and players after a match. Staff see them in `#/admin`, the
Reports tab. The section "For the owner: how to handle a report", near the end of this page, has
the steps. Two things to know:

- **The lists are read a page at a time.** Reports opens with the newest 100 reports. When there
  are more, its summary says "3 open among the newest 100", and **Load older** beside it reads up
  to 100 before them, as often as you press it. Only when the button is gone does the summary say
  "… in all". Closing a report doesn't move it, so an open report under 100 newer ones stays out of
  view until you load it. Close each report as soon as it is handled ("Close: dismissed" or "Close:
  acted on"). The Log is read in the same way, 200 entries at a time.
- **A flood of reports from guests.** Guests cost nothing to make, so somebody can fill the list
  with reports between guests of their own (up to 20 a day each). Set `config/limits/repDay` to
  `0` in the console: that closes reports for everybody until you set it back to `20`.

## Switching something off quickly

In `#/admin`, the Switches tab (admins only; each switch asks before it changes and works at once
for everybody):

- **Ranked matches Off:** nobody can join the ranked queue; matches under way go on.
- **Lobby chat, posting Off:** nobody can post.
- **Lobby chat, who may read it:** Everybody, Accounts only, or Nobody. **When the month's
  download quota runs out, set it to Nobody:** the chat's download stops at once, also for players
  who have it open.
- **Private messages Off:** nobody can send them.
- **Challenges to friends Off:** nobody can challenge a friend or say yes to a challenge that is
  still open; matches under way go on. The friends stay, and so does everything else.

**The list of who is online and the search for an opponent have no switch:** without them nobody
finds a match. What the rules do instead is slow a script down, because each change of a player's
row goes to everybody in the lobby, and each change of the casual queue to everybody who
searches in it. One player can come online or change its status at most once every 2 seconds, and
start a casual search at most once every 2 seconds. Going offline and ending a search are never
held back, so whoever closes the game always goes.

- At 50 players online with half of them in the lobby, one script account can now cost about
  0.35 GB a day this way. Before, 10 changes a second cost 3 GB a day, and 100 a second the whole
  month in about 8 hours.
- It counts per player: somebody who makes ten guests gets ten times as much through. And no rule
  can stop a script that only reads (`CONTRACT.md` §10, "Not guaranteed").
- Honest players hardly notice. The game sends its own changes together, 2 seconds apart. Somebody
  who reloads the page shows as offline for about 2 seconds, and a search started right after
  another one waits as long.
- The ranked queue has no such limit: only an account with a verified address can join it, and
  **Ranked matches Off** (above) or a ranked ban closes it.

The same switches are `config/flags/ranked`, `config/flags/chat`, `config/flags/dm`,
`config/flags/challenge` (true or false) and `config/flags/chatRead` (`all`, `accounts` or `none`) in the
console. Change only that one
value there, never all of `/config`, and note that a change in the console leaves no entry in the
staff log.

## The news in the lobby

The banner at the top of the lobby shows the logo and, beside it, up to five pieces of news. In
`#/admin`, the **News** tab (admins only) has a form for each:

- **Title** (at most 40 characters) and **Text** (at most 100, may stay empty). Plain text: a web
  address is only text, nobody can press it.
- **Button:** where it leads inside the game, or none. The lobby shows the button only while it can
  open that place.
- **From** and **Until**, in your own time zone. The piece comes and goes by itself, so you can write
  an event's news days before it.
- **Save** puts it in everybody's lobby at once, or at its start. **Take down** ends it now. The old
  text stays in the form until you write over it.

With several pieces each one stands for 8 seconds; the dots go to any of them. On a phone the
**People** tab leaves the banner out, so that the chat has room. Every change is in the Log tab, with
who made it. A piece is about a quarter of a KB for everybody who has the game open, and nothing more
is read for it: the news come with the settings.

## The Saturday Cup

Every Saturday from noon to 3 PM in Los Angeles every ranked game counts, and the best player wears
the crown for a week. It runs by itself: nobody starts it, ends it or counts points. What it needs
is a calendar with the next Saturdays, and that one you renew.

Players can sign up for it, and everybody in the lobby sees how many have, but not who. It only
says that somebody means to come: every ranked game in the hours counts, and the first one signs its
player up.

**Every three months, the calendar.** From `willow/`:

```
node tools/config/cups.mjs > cups.json
firebase database:set /config/cups cups.json
```

The first command only writes the file: the last Saturday, whose winner has the crown, and the next
13, each with the right hour in summer and winter. The second one replaces the old calendar, and you
can do it at any time, also while a cup is on. (Without the command: in the console, Realtime
Database, Data, go to `config/cups` and choose "Import JSON" there. Never import at `config`
itself.) When the calendar runs out, the lobby's clock is gone and the Cup tab says "No Saturday Cup
is planned right now."; nothing else breaks.

**Calling one off, or moving it.** Each cup is one row of `config/cups`, named after its day:

- **Off:** delete the row. If the cup is on, it stops at once and has no winner.
- **Another time:** change `from` (the first moment), `to` (the last) and `end` (an hour after `to`:
  until then a game that began in time may still bring its points). They are times in milliseconds;
  `node -p "Date.parse('2026-12-26T14:00-08:00')"` prints 2 PM Pacific on that day. Keep `from` and
  `to` on one UTC day, so both before 4 PM Pacific (5 PM in summer), because the limits of 20 ranked
  games a day, and 3 against the same player, count by that day.
- **One more:** a new row with another day as its name, `2026-12-31` for example.

**The points** are in `config/cup`: `win`, `run` (from the third win in a row on) and `loss` (a loss
that was played to its end). Change them only between two cups. What the badges (6, 12 and 20
points) and the crown (12) ask for is part of the game and its rules, and needs a release.

**Taking a cheater out**, in this order:

1. A ranked ban in `#/admin`, in the Top 100 tab, so that nothing more is counted. For a player who
   isn't on the board there, in the console: under `mod/rb/<player id>` write `until`, the time in
   milliseconds at which it ends (a number, without quotes), and `why`, the reason, which the player
   reads. Without `why` the ban counts all the same, but the player reads only until when. A ban
   from the console has no entry in the Log, but it stands in the tab's list of ranked bans, where
   you can lift it.
2. In the console, delete `cup/<day>/s/<player id>`, their row in the table. Leave their sign-up,
   `cup/<day>/in/<player id>`, and the number `cup/<day>/n` as they are: each player's game moves
   both together, and a number typed by hand would stay wrong. With the ban the player can't sign up
   or bring in a game any more.
3. If `cup/<day>/top` names them: set its `u`, `n` and `p` to the player id, the name and the points
   of the best row that is left; of several with as many points, the one with the smallest `at`. If
   nobody is left, delete `top`.
4. What the points had unlocked: `bronze`, `silver`, `gold` and `champion` under `ach/<player id>`,
   if their value is that day.

Players who have the game open see a new champion when they open it the next time.

The points and sign-ups of past cups stay in the database, about 0.15 KB for each player and cup, and
nothing shows them. You may delete `cup/<day>` of a cup that is more than a month old.

## Making somebody admin or moderator

1. The player signs up in the game with an account.
2. In the console, Authentication, Users: copy their **User UID** (their player id).
3. Realtime Database, Data: under `admins` (or `mods` for a moderator) add a child with that id
   as its name and the value `true`, typed without quotes. A text "true" doesn't count.
4. They sign in again or reload: the lobby shows them the Staff box, and `#/admin` the staff
   tabs.

Deleting the entry takes the role away at once. No player, admin or not, can write these entries;
only the console can.

## Deleting a profile (freeing a username)

In Phase 1 a username can only be taken back in the console, for example from somebody who took a
name to keep it from its owner, or who made an account with somebody else's address (the next
section).

**First check** that `rk/pend/<player id>` doesn't exist. If it does, that player has a ranked
game whose result isn't applied yet, and the result needs the player's name: wait until it is
gone (the game applies it within minutes, or the next time the player opens the game).

**Then delete, all four:**

1. `profiles/<player id>`;
2. `presence/<player id>`, the player's row in the lobby's list. Otherwise they stay in the list
   under the old name: the rules can't remove a row;
3. `lb/<season>/<player id>` (now `lb/S1/…`), their leaderboard row, which would keep the old name;
4. `usernames/<the name's key>`: delete it to free the name for somebody else, or set it to `-`
   (a text with a minus) to keep it from everybody.

**What happens then:** the account still exists and can sign in. It has no username and may
claim a new one. Its ratings, SP and games stay; its own profile shows its games under "No
username". Other players' histories keep the old name, because each game copied it when it was
applied. Until it has a new username, the game asks for one before ranked play (a rating change
needs the player's name). The table of the last Saturday Cup shows the old name for a week; if that
matters, change `n` in `cup/<day>/s/<player id>`, and in `cup/<day>/top` if they won.

To remove a person completely, also delete their user in Authentication, Users. Their other rows
(ratings, history, wallet, purchases, achievements, points and sign-ups in the cups, friends, messages) stay under
the player id; the full list of top-level names is in `CONTRACT.md` §3.

## An account made with somebody else's address

A player writes: the game says "This email already has a Scape account", but they never made
one. Anybody can make an account with any address; only opening the verification email proves
that the address is theirs. So somebody else may have made one with this player's address, and
chosen its username.

1. In the console, Authentication, Users: find the address and copy that account's **User UID**.
2. **Check that it never verified the address.** The game marks a verified address with an entry
   under `em` (Realtime Database, Data) whose value is the account's User UID. The entry's name is
   the address in small letters with every `.` written as `,`; for Gmail also without the dots
   before the `@` (googlemail.com counts as gmail.com): `A.Lice@gmail.com` is
   `alice@gmail,com`. If there is an entry, stop: the address was verified from the player's own
   inbox, so the account may be theirs after all.
3. Delete that user in Authentication, Users.
4. Delete or block its username with the four deletes of "Deleting a profile": set
   `usernames/<the name's key>` to `-` if nobody should have the name. (An account that never
   verified can't have played ranked, so there is no `rk/pend` to wait for.)

After that, the address's owner can make their own account with it.

**Don't reset the password for them**, and don't send them to "Forgot your password?". A new
password lands them in the other person's account, under the other person's username, which
they can't change.

## A wallet row damaged by hand

`wallet/<player id>` holds a player's SP: exactly `{sp, fw, m}`, where `sp` is a whole number of
SP, `fw` the day of their last ranked win (whole days since 1 January 1970, UTC) and `m` the id of
their last applied match. If somebody edits it by hand and gets it wrong (another field, a
negative number, text instead of a number), **every ranked result of that player is refused, and
so are their opponents' results**, because one update writes both wallets.

To repair it, put back a correct row:

- `sp` = 10 × their applied ranked games (`ratings/<player id>/g`) + 30 × the days with at least
  one ranked win (count the days of their wins in `history/<player id>`);
- `fw` = the day of their newest win in `history` (its `at` divided by 86,400,000, rounded down),
  or `0` without a win;
- `m` = `ratings/<player id>/m`.

The waiting results apply by themselves the next time a player of each game opens the game.

## A ranked lock that doesn't go away

`rk/pend/<player id>` names a player's ranked match until its result is applied to the ratings,
and keeps the player out of the ranked queue until then. The game clears it by itself, within
minutes or at the player's next visit. If one stays for days:

- Look at `matches/<the match id it names>/result`. With `applied`, a `void` or a `dispute` there,
  the lock goes the next time the player opens the game.
- If the result is final but never applies, and the wallets ("A wallet row damaged by hand") and
  both profiles are fine, look for `history/<player id>/<match id>` of either player with an `at`
  older than the match's `meta/at`: a row left by an older match under the same id, which the
  apply can't write over. (The rules refuse a new match under such an id, so this should never
  happen.)

Then, in the console, one of:

- delete those old history rows. The waiting result applies at the next visit of either player,
  and both locks go with it. This is the one exception to "never edit a history row by hand"; or
- delete both players' `rk/pend` rows and the match, `matches/<match id>` together with its chat
  `mchat/<match id>`. That game then changes nobody's rating.

**A dispute of your own.** A dispute you raised yourself on a game you played can only be ruled by
another admin: until then it counts against both players and keeps the two apart in ranked. If you
are the only admin, make another account admin for it ("Making somebody admin or moderator").

## Never do this

- **Never change `elo/place` or `elo/floor` during a season.** Ratings and the board would no
  longer agree with the games played.
- **Never reset or lower the lobby chat's counter `chat/g/h`.** It counts every post there ever
  was; messages would overwrite each other and the staff log would point at the wrong ones.
- **Never apply `seed.json` a second time.** It writes that counter's first value.
- **Never write all of `/config` again.** It resets the switches (and anything else changed since).
  Change single values.
- **Never delete a profile while `rk/pend/<player id>` exists** ("Deleting a profile").
- **Never edit a wallet, a rating or a history row by hand** ("A wallet row damaged by hand").
- **Never delete entries of the staff log (`mod/log`).** It is the only record of what staff did.

## The first start

Once, before players come, in this order. **Email/Password stays off until step 4.** Only an
account can claim a username, and a guest isn't one, so before step 4 nobody can take a name that
`seed.json` reserves in step 3 ("Admin", "Moderator", "Scape" and the rest). So look in
Authentication, Sign-in method first: if Email/Password is on already (legacy Scape's accounts used
it), switch it off until step 4.

1. **The rules:** deploy `database.rules.json` (`firebase deploy --only database` from the
   repository's top folder).
2. **`/config`:** the values of `willow/tools/config/config.prod.json`, written once at
   `/config` (for example `firebase database:set /config willow/tools/config/config.prod.json`).
   This is the only time all of `/config` is written. Right after it the calendar of the Saturday Cup
   ("The Saturday Cup"), which that file doesn't hold.
3. **`seed.json`, once:** the reserved usernames and the lobby chat's first counter, as one update
   from the root (`firebase database:update / willow/tools/config/seed.json`). Never again.
4. **Email/Password on:** Authentication, Sign-in method, Email/Password. Switch on Anonymous there
   too if it isn't on yet: every player starts as a guest, you as well.
5. **You sign up** in the game. The reserved names are taken now, for you too.
6. **You as admin:** add yourself under `admins` ("Making somebody admin or moderator").
7. **The six checks the emulator can't do** (`willow/tools/rules/spike-p1/VERDICT-P1.md`,
   "Check once in production"), with two test accounts:
   1. The rules deploy, and a lobby message with a line break in it is refused.
   2. After verifying its email, an account's next post is accepted: the sign-in now says
      "password" and "email verified", and the game uses that at once.
   3. Switching the lobby chat's readers to Nobody stops an open chat (with or without an error
      on screen).
   4. A player who signs out (or another player signs in on the same browser) leaves the lobby
      list and the queue correctly.
   5. A ranked game between the two accounts ends with its rating change applied under the real
      rules; note how long it took.
   6. A player who starts a search and closes the tab within 2 seconds disappears from the other
      player's list of who is online.
8. **Then the weekly check begins.** Look at the numbers after the first evening with players.

## A release with a new protocol version

Some releases change how a game is played or what the database accepts: `PROTOCOL_VERSION` in
`willow/src/net/contract.ts` goes up. An older game and the new one can't play with each other then,
and a match that is running can't go on under the new rules. So the switch comes first and the new
files come last. Not in the hours of a Saturday Cup, nor in the hour after them, in which its last
games may still come in.

1. **Before it:** rule on every dispute that waits (the new staff page can't replay a game of the
   older version), and keep a copy of the live rules.
2. **`./release.sh <version> --notes <file>`, up to its question "Publish release … now?".** Leave
   it there, and never use `--deploy` for such a release.
3. **`config/version/engine`: the new number,** that one value and nothing else of `/config`. From
   then on nobody begins an online game with the older version: the lobby says that there is a new
   one, and whoever was searching is taken out of the queue (before 1.5.6 not while they play Willow
   meanwhile: nobody pairs with their entry any more, and it goes after ten minutes). Matches that
   are running go on.
4. **Wait for those.** Everybody in a match has a row in `active`, with the match's id. Wait while
   that match has no `result` and its `head/at` is recent; without a `head` its players still choose
   their Ancients, and `meta/at` says how recent it is. A match that nobody has moved in for long
   belongs to somebody who is gone; the new version lets both players go when they come back.
5. **Deploy the rules.**
6. **Answer `y` in `release.sh`.** The release is public now. The installed apps from 1.5.2 on get
   it by themselves: at their next start, within four hours, or within five minutes where a player
   waits for it.
7. **Deploy the website,** at once: until then scapecg.com offers the older installers, and that is
   where the apps before 1.5.2 send their players.
8. **Look:** two players find each other, play and end a match.

In another order players lose by it. With the rules before the switch, two players who have just
been paired sit in front of a board that stands still, and nothing says why. With the new app or
page before the rules, whoever opens it in the middle of a ranked match can't move, and loses it.

**If something is wrong afterwards,** set `config/version/engine` one higher than the new version.
That closes online play for everybody, and running matches still come to their end. Then make
another release that repairs it. If it has to be the way back: wait for the running matches, then
the older rules, the older website and the older number, and make the release on GitHub a draft
again. The apps that have updated themselves meanwhile can't play online until the next release.

## How the numbers were measured, and measuring again

- `willow/test/tools/budget.probe.ts` is the probe; `willow/tools/budget/vitest.probe.config.ts`
  says how to run it (Chrome, the emulators, about 8 minutes for three matches, as here; about 11 with
  `BUDGET_MATCHES=6`). It writes `test-results/budget/bytes.json`.
- `node tools/budget/budget.mjs --distill <bytes.json> …` turns probe runs into `measured.json`
  (the matches of every run together), and `node tools/budget/budget.mjs` prints the month.
- `tools/budget/frames.mjs` reads the recorded frames; `test/tools/frames.test.ts` checks it on
  recorded ones.
- The leaderboard, the profiles, the cup's table, friends and messages are counted by their own browser
  suites; `CITED` in `budget.mjs` has their numbers and says where each comes from.

**Not checked yet:**

- Everything was measured on the emulators. The real service adds TLS (calculated here, about 31
  bytes per frame) and a handshake per new connection (estimated at 5 KB); the first weekly check
  shows the real numbers.
- The 100-connection limit, the "servers full" cover and the real Hosting traffic were not tried.
- The `--live` option of the prune and of the sweep has never been run, and whether the database accepts the token of
  `gcloud auth print-access-token` is not tested.
- The matches were played by the game's own scripted player on both sides, quickly. People may
  play longer matches; the bytes depend on the number of actions, not on the minutes.

## For the owner: how to handle a report

1. **Open the staff page.** Sign in and open the lobby: moderators and admins find a **Staff** box
   on its Play tab with a **Staff page** button, which opens `#/admin`. Only staff see the box and
   the tabs behind it: Reports, Mutes and Log, and for admins also News, Switches, Disputes and
   Top 100. (To make somebody staff, see "Making somebody admin or moderator".)
2. **Read the report.** Reports shows the newest 100 reports, open ones at the top. If the summary
   beside the title says "among the newest 100", there are older ones: press **Load older** until
   the button is gone to see every open report. Each one says:
   - what was reported: a lobby message, a private message, a message in a match, a name, or a
     player after a match;
   - who sent the report and who it is about, each with their name and player id;
   - the reason the reporter picked, and the reported words as the game stored them;
   - the reporter's own note.

   The game checked the quoted words against the stored message before it took the report. It did
   not check the note. Everything is shown as plain text, never as links or formatting.
3. **Decide what to do.**
   - **Nothing wrong:** press **Close: dismissed**.
   - **A bad lobby message:** press **Delete the message**. It is gone for everybody, and the Log
     keeps its words and its author. Private messages and match messages can't be deleted, so for
     those, mute the player.
   - **The player should be quiet for a while:** press **Mute**, pick 1 hour, 24 hours, 7 days or
     For good, and write a reason. The player sees the reason and when the mute ends, never who did
     it. A muted player can't post in the lobby chat, send private messages or type in a match.
     Emotes, friend requests, reports and blocks still work for them.
   - **Cheating in ranked:** an admin bans the player from ranked in the Top 100 tab (the
     leaderboard's tab). The Log shows the ban.
   - **An offensive name:** staff can't change a name. They may mute the player meanwhile: a mute
     still works on that account. The owner then removes the name, or blocks it for everybody, as
     "Deleting a profile (freeing a username)" says. Then close the report as acted on.
   - **Afterwards, press Close: acted on.** A report never punishes anyone by itself: closing it only
     marks it as handled. If someone else closed it first, the game says so.
4. **Quick actions in the lobby chat.** Each message's ⋯ menu offers staff **Delete** and **Mute**
   directly, without a report.
5. **Later.**
   - **Mutes** lists every mute that still runs. **Change** sets a new length and reason in place of
     the old one, and **Lift** ends the mute now.
   - **Ranked bans**, above the board in the Top 100 tab (admins only), lists every ranked ban that
     still runs, also of players who aren't on the board. **Lift** ends the ban now. The reason you
     may give for it goes into the Log.
   - **Log** shows the last 200 things staff did, with who and when, and up to 200 older ones at
     each press of **Load older**. Nobody can change or delete an entry.
6. **What staff can't do.** Moderators can't mute or lift other moderators or admins. Nobody can act
   against an admin or against themselves. An admin can't name the winner of a game it played.
   Where the screen can't tell that a player is staff, it offers the button anyway, and then says
   "That was refused. This player may be staff, or your staff role has been taken away."
7. **Emergencies (admins only):** the Switches tab, as "Switching something off quickly" describes.

## For the owner: how to judge a disputed game

**Where.** Open the staff page (the **Staff page** button in the lobby's Staff box, or `#/admin`)
and press **Disputes**. Only admins see this tab. It is the only place where you can see both
players' hands.

**What a dispute is.** In a match, each player's game checks every move the other one sends. When
a move doesn't check out, the game stops the match as a **no contest** and files a dispute: "move 7:
a move the rules do not allow". That is what the player's game *saw*. It is not proof. The proof is
the replay: the tab replays the whole match from its start with the game's own code and shows where
it really fails.

**Every day, first: who waits for a ruling.**
- At the top is the list of players with ranked games waiting for your ruling.
- Players with a red bar and "**can't join ranked: 3 of 3 …**" are locked out of ranked until you
  rule on one of their games. That can be an honest player who met three sore losers. Handle those
  first.
- Who waits is worked out from the disputes the tab has read. While it says "among the newest 100",
  press **Load older** beside it until the button is gone: a player kept out of ranked by older
  disputes shows up only then.
- Then work through "Open disputes", which shows the longest waiting first ("waiting 2 h 10 min").

**Open a match** with **Open the replay**. Read it from the top.

1. **The replay** box (the verdict):
   - **Red: "The replay fails at move 7: a move the rules do not allow. Juno wrote it."** Juno's
     side wrote something the game doesn't allow, or a state the game doesn't reach. It may be a
     modified game, or a broken one. The other player is in the clear.
   - **Red: "The handshake fails: Juno's revealed secret does not match its commit."** Juno's
     side cheated at the shuffle, before any move.
   - **Green: "Every check passes … the replay finds nothing wrong."** The moves are all fine.
     The player who disputed had a problem of its own: a broken game, or a false dispute.
   - **Gold: "The replay can't decide …" or "… can't judge it."** Something is missing (a move,
     a reveal), or the match was played with another version or other timers. You judge from what
     the screen shows.
2. **The disputes** box: each player's dispute, and whether the replay supports it. "What its game
   saw" shows that game's own numbers next to the replay's.
3. **Moves:** every move in words, who made it, when, and "passes" or "**FAILS**". Press **Show**
   at any move, or use Start / Previous / Next / **Last good move**. You see both hands, both
   boards, the ritual zones, the Ancients and the stack after that move, and what the move did, in
   the game's own words. "Last good move" is the game just before the bad one: you can see, for
   example, that the card the cheater "played" was in the other player's hand.

**Decide.** The tab picks what the replay suggests for each dispute already. A yellow line says
which ruling fits the replay ("The replay names Juno as the writer of what failed: ruling Rowan the
winner fits it.").

- **A casual match** gets only a review: *Upheld* (the replay supports it), *Rejected* (it doesn't),
  *The game's own error* (neither player is at fault), or *Unclear*. Add a note if you like and
  press **Save the review**. The players never see it, and nothing else changes.
- **A ranked match** gets a ruling:
  - **The no contest stands:** nobody's rating moves.
  - **Rowan wins** / **Juno wins:** the screen shows what each choice does to the ratings
    ("Rowan +13, Juno −13"). The change is made in the same moment as the ruling.
  - Set the review of each dispute (picked already), add a note for the log if you like (at most
    200 characters), press **Save the ruling** and confirm.
  - **A ruling can't be changed afterwards.**
  - Both players' waiting counts go down by one, and the two may be paired again.
  - **A game you played yourself:** you can only let the no contest stand, and another admin can
    name a winner. A dispute you raised yourself on a game you played can only be ruled by another
    admin.

**What fits, as a rule of thumb.**

| The replay says | Ranked ruling | Review |
|---|---|---|
| Red, it names player X | The other player wins | Upheld for the other player's dispute; Rejected for X's, if X disputed too |
| Green, nothing wrong | The no contest stands (or the winner of a finished game, if one had won) | Rejected; or *The game's own error* when the tab picks it (that player's game computed a different state from the same moves: a bug, not a lie) |
| Gold, can't decide | The no contest stands | Unclear |

**Afterwards.**
- The screen says "Ruled …: Rowan wins." and "The ratings changed: …".
- The winner's screen says "You win: decided by review".
- If it ever says "**The ratings have not changed yet**", press **Apply the rating change**. Only
  your page can make that change now, because the players' games no longer will.

**Also good to know.**
- **"Who disputes often"** lists players with more than one dispute in the list. Many *Rejected*
  next to one name is a player who files false disputes. Ranked bans are in the Top 100 tab.
- **"Open a match by its id"** opens a ranked match that ended void after it started (too many
  moves, or left stale), so that you can rule on that one too.
- **Ask the player for the "Export debug log" file** when the replay can't decide. After a no
  contest each player can save a file with what *their* device saw of that match, and nothing
  else.
- The list opens with the newest 100 disputes, and **Load older** reads up to 100 more at each
  press. Until the button is gone, every count and sentence speaks only of the disputes read
  ("among the newest 100").
- If the tab says "This tab is for admins, and your admin role has been taken away.", your role was
  removed.
