# Makotogotchi — Specification

> **Version:** 1.3 (approved; §22.9 and four more venues added — the rotation
> grew, the night came home, and a funded place became something to back)
> **Last Updated:** 2026-08-28
> **Status:** Source of truth for the entire project. No code lands that
> contradicts this document. When reality and this document disagree, one of
> the two is a bug — decide which, then fix it.

---

## Table of Contents

1. [Product](#1-product)
2. [Game Design](#2-game-design)
3. [Architecture](#3-architecture)
4. [Simulation Core](#4-simulation-core)
5. [Tuning](#5-tuning)
6. [Persistence](#6-persistence)
7. [Realtime Protocol](#7-realtime-protocol)
8. [Identity, Rate Limiting, and Abuse](#8-identity-rate-limiting-and-abuse)
9. [HTTP API](#9-http-api)
10. [Render Engine](#10-render-engine)
11. [User Interface](#11-user-interface)
12. [Web Push](#12-web-push)
13. [Economy and Minigame](#13-economy-and-minigame)
14. [Repository Layout](#14-repository-layout)
15. [Configuration](#15-configuration)
16. [Testing Strategy](#16-testing-strategy)
17. [Build and CI](#17-build-and-ci)
18. [Deployment](#18-deployment)
19. [Cloudflare](#19-cloudflare)
20. [Build Phases](#20-build-phases)
21. [Liveliness and Community Program](#21-liveliness-and-community-program)
22. [The Living Room](#22-the-living-room)
23. [Dynamic Difficulty](#23-dynamic-difficulty)
24. [Caretaker Titles](#24-caretaker-titles)
25. [Pet Wants](#25-pet-wants)
26. [The Ancient Code](#26-the-ancient-code)
27. [Appendix: What the Original Got Wrong](#27-appendix-what-the-original-got-wrong)

---

## 1. Product

### 1.1 The Pitch

Makotogotchi is **one chinchilla, on the internet, that everybody shares.**

There is exactly one pet. It is always alive and always simulating, whether or
not anyone is watching. Anyone who opens the URL becomes a caretaker
immediately — no account, no login, no friction. They can feed it, clean it,
play with it, treat it when it's sick, and sing it to sleep. Everyone
connected sees every action as it happens, attributed by name.

If the community stops caring for it, it dies. Permanently. Its grave joins a
memorial wall recording its name, its lifespan, how it died, and who kept it
alive the longest. Then a new egg begins to hatch, and the community names it.

### 1.2 Design Goals

| Goal | Why it matters |
| --- | --- |
| **Presence must be felt** | The single thing that makes this different from a solo tamagotchi is seeing other people. Presence and attribution are not decoration; they are the product. |
| **Stakes must be real** | Permanent death is what makes the daily check-in matter. A pet that cannot die is a screensaver. |
| **A lone caretaker can rescue it** | At 3am with one person online, that person must be able to pull the pet back from the brink through sustained effort. Otherwise the game punishes people for being loyal. |
| **A lone caretaker cannot sustain it** | Over weeks, keeping the pet thriving must require the group. Otherwise there is no reason for the group. |
| **Griefing must be structurally impossible** | Not "hard", not "rate-limited enough" — impossible. See §2.4. |
| **The simulation must be honest** | The pet's state is a pure function of its event history and elapsed time. No fudging, no client authority, no drift. |

### 1.3 Non-Goals

- Multiple pets, private pets, or per-user pets.
- User accounts, passwords, or SSO. (The caretaker cookie is designed so that
  linking an Authentik identity later is additive, not a rewrite.)
- Real-money purchases of any kind.
- Free-text chat. Emoji reactions only — moderating text chat is a project of
  its own and this is a toy for friends.

---

## 2. Game Design

### 2.1 The Core Loop

```
        ┌─────────────────────────────────────────────┐
        │                                             │
   needs decay in real time                           │
        │                                             │
        ▼                                             │
   pet visibly suffers ──► push alert fires ──► caretakers arrive
        │                                             │
        ▼                                             │
   caretakers act (attributed, live, cooperative) ────┘
        │
        ▼
   needs recover ──► pet thrives ──► ages ──► evolves
        │
        └──► or doesn't ──► health drains ──► death ──► memorial ──► new egg
```

### 2.2 Needs

Five needs, each an integer in `[0, 1_000_000]` (display divides by 10,000
for a percentage with two decimal places; see §4.2 for why integers — this
matches `NEED_MAX` in §5, which is authoritative).

| Need | Decays because | Restored by | Notes |
| --- | --- | --- | --- |
| **Hunger** | Always (slower asleep) | `FEED` | The pacesetter — the fastest-decaying need, so it is what drives most check-ins. |
| **Energy** | Awake hours | Sleeping; `LULLABY` helps it fall asleep | *Recovers* while asleep. Effectively self-solving unless the pet is kept awake. |
| **Hygiene** | Always | `CLEAN` (a dust bath — chinchillas bathe in volcanic dust, not water) | Slowest decay. |
| **Joy** | Always | `PLAY`, `PET` | Second-fastest. Drives the social actions. |
| **Health** | **Never on its own** | `MEDICATE` (only while `SICK`); regenerates slowly when no need is critical | The death clock. See §2.3. |

**Health is the only need that kills.** The other four are warning lights.
This is deliberate: it produces a long, legible, two-stage failure — first the
pet is visibly unhappy for many hours (recoverable, alarming, motivating),
then it starts actually dying.

### 2.3 Health and Death

Health does not tick down on a timer. It drains **in proportion to how badly
the other needs are neglected**.

Health is stored in raw units, `healthRaw ∈ [0, HEALTH_MAX]` with
`HEALTH_MAX = 10¹²` — a scale decoupled from the need scale so the drain
formula is pure integer arithmetic with no division anywhere:

```
drainPerTick = HEALTH_DRAIN_PER_NEED × Σ max(0, CRITICAL_THRESHOLD − value)   over hunger, energy, hygiene, joy
             + HEALTH_DRAIN_SICK        if the SICK ailment is untreated
             + HEALTH_DRAIN_AGE × (1 − vigour)   if stage is ELDER or SAGE
regenPerTick = HEALTH_REGEN             if no need is below CRITICAL_THRESHOLD (not ELDER or SAGE)
             = HEALTH_REGEN_ELDER       if ELDER or SAGE, no need is below CRITICAL_THRESHOLD, and vigour = 1
drainPerTick = regenPerTick = 0         while meditating (§2.8)

hold(rampDay)       = min(cap, ELDER_HOLD_START + ELDER_HOLD_STEP × rampDay)
                      ELDER_HOLD_START = 600_000 (60%), ELDER_HOLD_STEP = 25_000 (2.5 points a day)
                      cap, ruleset 1: ELDER_HOLD_CAP = 850_000 (85%, reached on ramp day 10)
                      cap, ruleset 2: ELDER_HOLD_CAP_FRAIL = 800_000 (80%, ramp day 8) for a FRAIL form
                      cap, ruleset 3: ELDER_HOLD_CAP_V3 = 750_000 (75%, ramp day 6), and
                                      ELDER_HOLD_CAP_FRAIL_V3 = 700_000 (70%, ramp day 4) for FRAIL (§23.2)
vigour (ELDER only) = clamp((mean(needs) − (hold − ELDER_BAND)) / ELDER_BAND, 0, 1)
                      ELDER_BAND = 100_000 (10 points); per-mille integer arithmetic
                      with no ramp (rampDay = null), the original rule:
                      clamp((mean − CRITICAL_THRESHOLD) / (LEGACY_ELDER_HOLD_MEAN − CRITICAL_THRESHOLD), 0, 1)
vigour (SAGE)       = the same band under a flat line, no ramp (ruleset 4):
                      SAGE_HOLD_MEAN = 650_000 (65%), SAGE_HOLD_MEAN_FRAIL = 600_000 (60%)
```

**Old age is held off by care, not by a clock — and the care asked for rises.**
The first generation died of age at 26 days under attentive care from ten
people, and the community said so: a death nobody could have prevented is not
a stake, it is the game killing the pet. The age drain therefore scales with
how well the elder is kept. Held to a flat 60% mean, though, an elder was
kept indefinitely by any group that cleared one easy bar, and the second
generation passed a month. So the line climbs: an elder stays technically
keepable for good, but every day it takes a little more.

`vigour` reads the *mean* of the four needs against a hold line that starts at
60% and rises 2.5 points per elder day to a cap, which under ruleset 3 is 75%
(§2.3, below) and which it reaches on the sixth day; the first two rulesets
capped it at 85%, on the tenth. At or above the line `vigour` is 1: age drains nothing and the
elder regains health slowly (`HEALTH_REGEN_ELDER`, a quarter of the adult rate
— about four days from empty to full). Below it, `vigour` falls linearly across
a fixed band, `ELDER_BAND`, ten points wide, and the age drain is
`HEALTH_DRAIN_AGE × (1 − vigour)`: half rate five points under the line, full
rate (about ten days from full health) ten under it. Any need below critical
adds the ordinary neglect drain on top. A band that travels with the line,
rather than one anchored at the critical threshold, is what gives a shortfall
teeth: with the line at 85%, a 75% mean costs the full age drain.

The rule reads the mean on purpose: an elder loses close to half its hunger
overnight at ten caretakers, so any bar applied to the instantaneous needs is
crossed every night, and the elder would fade regardless. Averaged, the night
is paid for by the day, a lapse shows as a slow decline, and a rally reverses
it. An elder is still more work than an adult — its needs decay ×1.2 — and two
caretakers cannot hold one (§16.2); that is the group's job, which is the
point. What it asks of that group is keen, though. Against the real
simulation, the 85% line is held only by a bot that refeeds on every cooldown,
minute by minute, for tens of thousands of actions a month; ten people looking
in every half hour lose the elder within three weeks (§16.2). That was too
keen. Ordinary good care, five to twenty caretakers checking in every thirty to
ninety minutes, lost the elder around elder day 16 to 21, and only
near-continuous play survived. The intent stands (an elder that can be kept
indefinitely, gets harder with age and punishes neglect) but "good care", not
"perfect play", must be enough, and so ruleset 3 lowers the cap (below).

**The ramp starts by event.** `rampDay` is the number of whole days since the
ramp began, and when that was is part of the history, so it enters the fold
the only honest way, as an event (§23.2's precedent). The leader appends one
`ELDER_RAMP` per generation, at the first observation in which the state does
not yet carry `PetState.elderRampFromTick`; the reducer sets that field to the
event's tick and ignores any later event. The ramp counts from the later of
that tick and the first elder day, so a pet still young when the event lands
ages by the flat rule until it is an elder and then ramps from its first elder
day. For the generation alive when the ramp shipped, the event lands at release
and the line starts at 60% on release day. For a new generation it lands just
after the hatch.

With no `ELDER_RAMP` the field is absent — absent, not null, so a serialized
state is byte-identical — and `rampDay` is `null`: the original rule,
`clamp((mean − 20%) / (60% − 20%))`. Every log written before the ramp folds
as it always did, and the golden fixtures are untouched. The append is
idempotent: the engine re-checks the field under the write lock, and the first
append sets the very field that check reads, so two leaders, a retry or a
restart cannot double-append.

**A FRAIL elder is asked for less.** The form decided at the ADULT boundary
(§2.8) follows the pet into old age: a FRAIL one's needs decay 15% faster than
a STEADY one's, so the same line costs it more care. Its hold line therefore
stops at 80% (`ELDER_HOLD_CAP_FRAIL`), reached on ramp day 8; every other form
climbs on to 85%. The start and the step are the same for all of them, so the
two lines coincide until day 8 and no log lived before then can tell them
apart. The cap is read only under ruleset 2 (§23.2). In the targeted check,
a 5-caretaker room kept a FRAIL elder alive for sixty days at 80% where it lost
the same elder in 17–26 days at 85%.

**The line caps at 75%, and FRAIL at 70% (ruleset 3).** The start and the step
are unchanged, so the cap is reached on ramp day 6 (day 4 for FRAIL) and the
first days read as they always did. The ten-point band and the age drain are
unchanged. Against the real simulation under ruleset 3, with sickness on,
two seeds and 45 elder days, a good human (a visit every 30 to 90 minutes, four
moves each) kept the elder alive in rooms of 5, 10 and 20, with or without a
weekly eight-hour waking gap, and a room that did nothing lost it inside a day
(§16.2).

**A Sage is asked for less (ruleset 4).** An elder that has meditated (§2.8)
stands against a flat line ten points under the ruleset-3 caps: 65%, and 60%
for FRAIL (`SAGE_HOLD_MEAN`, `SAGE_HOLD_MEAN_FRAIL`). It never ramps. The band,
`HEALTH_DRAIN_AGE`, `HEALTH_REGEN_ELDER` and the critical-need drain are the
elder's, so a Sage is still mortal and still dies of `age` under poor care,
and every rule below that says "elder" holds for a Sage too (`isOld`). Its
needs decay at the adult rate rather than the elder's ×1.2. In the property
tests, ten people looking in every half hour keep a Sage alive and above half
health for twenty days; one held at a 70% mean, under the elder's 75% line,
keeps its health; and one held at 55% still dies of age (§16.2).

**Meditation holds health still.** For the two days of meditation (§2.8)
`healthTerms` returns no drain and no regeneration of any kind, need, sickness
or age, and reports the elder's standing against its line unchanged, so the
screen and the fold agree that nothing is moving. A pet that sits down sick
stays sick and loses nothing; medicine still cures it.

`causeOfDeath` is decided at the death tick from the same terms the health
step used — instantaneous attribution keeps the rule a pure function of state;
a rolling account would require per-tick history the state deliberately does
not carry. Under ruleset 2 the order is:

1. **A need deficit**, the worst need: starvation is still starvation, however
   ill the pet also was.
2. **Otherwise an elder below its hold line** (`vigour < 1`) dies of `age`,
   *even if it is sick*.
3. **Otherwise sickness.**

A pet that dies of old age under devoted care is a *win*, and the old rule
could not say so. It named the largest drain at the death tick, and a sick
elder's illness drain (`HEALTH_DRAIN_SICK`) is ten times the age drain at its
worst, so an elder worn down by age read as dying of illness. Now it reads as
what it was. Histories from before ruleset 2 keep that largest-drain rule (tie
order: needs, then sickness, then age), because the cause is stored in the
folded state and an old log must fold to the state it always did.

Illness on the memorial therefore becomes rare under ruleset 2, and that is
accepted. A sick pet that is not an elder, with every need above critical,
holds steady (sickness drains exactly what an adult regenerates), so any
non-elder's death has a need below critical and is credited to that need.
"Died of illness" survives only for a sick elder at its hold line, whose
regeneration is a quarter of the sickness drain.

**What the screen blames is ordered differently on purpose.** `derive`'s
health view (`HealthView.reason`) names what a caretaker can fix first: under
ruleset 2 a critical need, then sickness, then age, each only while it is
actually draining. A sick adult with a need under 20% is told about the need,
because sickness alone only stalls an adult and feeding is the cure; a sick
elder below its line is told about the sickness, because medicine is, even
though it will be buried as old age if it dies. The gravestone credits what the
pet was, the screen what can be done. Ruleset 1 names the largest drain in both
places.

Consequences that fall out of this for free, rather than being special-cased:

- A pet with one need slightly below critical loses health *slowly*. There is
  a long, forgiving ramp.
- A pet with every need at zero dies fast. Total abandonment is fatal.
- Restoring **any** need immediately slows the bleeding. Partial help helps,
  which means a single caretaker who can only manage a few actions still
  meaningfully extends the pet's life. This is the "a lone caretaker can
  rescue it" goal, satisfied by the shape of the rule rather than by a
  special case.
- Sickness drains `HEALTH_DRAIN_SICK` a tick, exactly the adult regen rate: a
  sick adult with no critical need holds its health instead of gaining it, and
  one with a critical need loses it faster. Alone it is not fatal to an adult.
  An elder's regen is a quarter of that, so a sick elder loses the difference —
  full health to zero in about 31 hours. Medicine cures it and restores a
  little health.

When `health` reaches `0`, the pet dies.

### 2.4 Why Griefing Is Impossible

There is no action in the game that reduces a need or damages the pet. The
worst thing a malicious visitor can do is help.

This is a structural guarantee, not a mitigation. Rate limits (§8) exist to
protect the *server* and to pace the *game*, not to protect the pet from
players. A determined attacker with a thousand IPs achieves: a well-fed pet.

The consequence to accept: the classic tamagotchi overfeeding-makes-you-sick
mechanic is gone. It is replaced by **diminishing returns** (§2.6), which
provides the same "you cannot just spam the button" pressure without handing
anyone a weapon.

### 2.5 Actions

| Action | Restores | Global cooldown | Per-caretaker cooldown | Available when |
| --- | --- | --- | --- | --- |
| `FEED` | Hunger (or energy, with a drink — §13.2) | 50s | 3 min | Awake — or in any daytime sleep (a nap or a lullaby), with a drink, which wakes it |
| `PLAY` | Joy | 60s | 3 min | Awake, energy > 10% |
| `CLEAN` | Hygiene | 90s | 5 min | Awake |
| `MEDICATE` | Clears `SICK`, small health | 5 min | 10 min | `SICK` present |
| `LULLABY` | Energy; induces sleep | 2 min | 5 min | Awake, energy < 25% |
| `PET` | Small Joy | 10s | 30s | Always (even asleep) |

(Cooldowns are whole ticks — 10-second quanta — which is why `FEED` is 50s
rather than a rounder 45s.)

**A meditating pet turns care away (§2.8).** `canPerform` rejects `FEED`,
`PLAY`, `CLEAN` and `LULLABY` with `MEDITATING` for the two days, the same four
sleep refuses, and checks it before any cooldown, since no wait would make the
action possible. `PET` and `MEDICATE` stay available and apply normally: a pat
is gentle enough, and a pet that sat down sick can still be cured. The copy
reads "<name> is in deep meditation" (short form "Meditating", glyph 🧘). From
ruleset 5 the second day turns away everything, a pat and medicine too, with
`DEEP_MEDITATION`: "<name> is in deep meditation — nothing can reach it now"
(short form "Deep meditation", glyph 🧘).

**Global cooldown** is a property of *the pet*, not of the player: the pet is
busy eating; wait for it to finish. The UI says so in those words. This
reframes throttling as game logic instead of punishment, and it is what makes
a crowd of fifty people no more effective than a crowd of five — which is
exactly the pressure that makes sustained, spread-out care the winning
strategy.

**Per-caretaker cooldown** is what prevents one person from soloing the pet
indefinitely.

**Both cooldowns are spent by an action that restores nothing**, and that is a
decision rather than an oversight. Not spending them would be the friendlier
rule, but `lastActionTick` is fold state: making it conditional on the action
having had an effect would change how every historical log replays, which §3.1
forbids for what is ultimately a courtesy. The case it would have softened is
largely designed out anyway — since the allowance line above and the care
tile's own warning, a caretaker sees "Spent" or "Not needed" *before* the
press rather than discovering it afterwards.

`PET` exists as the always-available, low-value action so that a caretaker who
arrives during a global cooldown still has something to do, and so that a
sleeping pet is still interactive.

`PLAY` costs the pet `PLAY_ENERGY_COST` energy (the minigame pro-rates this by
duration). This is what makes energy a live mechanic: without it, the nightly
recovery outpaces awake decay so thoroughly that `EXHAUSTED`, involuntary
naps, `LULLABY`'s daytime gate, and `PLAY`'s own energy gate would all be
unreachable states. With it, a heavy play day genuinely tires the pet and
`PLAY` acquires a real tradeoff.

**Caretaker budget.** For each `(caretaker, need)`, the total *applied*
restoration over any rolling window of 7 pet-days may not exceed
`CARETAKER_WEEKLY_BUDGET_DAYS × dailyDecay(need)`. Actions beyond the budget
still validate but apply 0. `MEDICATE` is exempt — an emergency responder is
never turned away.

This is the structural encoding of §1.2's "a lone caretaker cannot sustain
it", and it exists because cooldowns alone *cannot* encode it: a burst rescue
needs more than a day's decay applied within 30 minutes, while solo
sustainment needs less than a day's decay per day — no per-action cooldown
satisfies both. The budget does: one person can supply ~4 days of decay per
week (rescues cost about one day's worth, so bursts fit), but sustaining the
pet requires 7 — arithmetically impossible alone, barely possible for two,
comfortable for three. The constant *is* the minimum viable community size,
in the same spirit as §2.4's structurally-impossible griefing.

**The allowance scales with the care multiplier**, because the demand it is
measured against does (§23). It is denominated in days of *nominal* decay, so
leaving it flat while decay climbed made the ratio above — the one the whole
design rests on — quietly tighten as a community grew:

| Multiplier | A week of demand | One allowance | Caretakers a week needs |
| --- | --- | --- | --- |
| 1.00× | 7.0 nominal days | 4 | 1.75 |
| 1.68× | 11.8 | 4 | 2.94 |
| 2.83× | 19.8 | 4 | 4.95 |
| 4.00× | 28.0 | 4 | **7.00** |

"Barely possible for two" was only ever true at the baseline. At the cap the
same rule quietly demanded seven people spending every point of every
allowance perfectly, on all four needs, every week — and the people who met
that wall first were the regulars, because they are the only ones who ever
spend an allowance to the end. They read it as the pet refusing them
personally, which is exactly what §2.4 promises the game never means.

Scaling holds the ratio at 1.75 everywhere. Total supply still rises with
headcount — §23's actual premise, and untouched — but the share of a week any
one person is asked to carry no longer rises with the size of the room. A
property test pins the ratio across the multiplier's whole range, and a second
pins `CARETAKER_WEEKLY_BUDGET_DAYS < BUDGET_WINDOW_DAYS`, which is the line
between this game and a single-player one.

The budget is folded from the event log like all other state: a 7-slot ring
of per-pet-day applied totals per active `(caretaker, need)`, pruned when
stale.

**The budget has to be visible, for the same reason §23.3's multiplier does.**
An action that applies nothing is indistinguishable from a broken button, and
for a long time the game answered every one of them with a single line —
*"Makoto wants someone else's attention"*. That sentence has two failure modes
and it hit both. It is false whenever the need was simply full, which is most
of the time; and where it *was* true it reached the committed regulars first,
because they are the only people who ever spend an allowance, phrased as the
pet turning them away personally. A shared budget meaning "not you, someone
else" is precisely what §2.4 promises the game will never say.

So two pure, read-only views of the budget sit in `src/sim/score.ts` and the
UI reads both rather than keeping a second copy of the arithmetic:

- `allowanceRemaining(state, caretakerId, tick)` — what this caretaker has
  left of each need's weekly allowance, as whole percentages. It renders under
  the meters beside the community line, so the panel states demand and supply
  together: *"👥 9 named caretakers this week · Makoto needs 3.0× the care"*
  over *"🎟️ Your week's allowance · 🍖 60% · ⚡ 100% · ✨ 25% · 💛 0%"*. A
  viewer with no caretaker cookie yet has no allowance to report and the line
  is absent rather than invented.
- `zeroApplyReason(state, action, caretakerId, tick)` — `SPENT` when this
  caretaker's allowance for the action's need is gone, `SATED` when the need
  is full enough that §2.6's curve rounds to nothing, `null` when the action
  would do something. The allowance is reported first when both are true: a
  full pet empties on its own, while a spent allowance is the caretaker's own
  ceiling and is the fact they are missing.

The verdict reaches the player *before* the press, as the care tile's reason
line (§11.3's locked-control vocabulary, though the tile stays pressable —
the action is legal, merely pointless), and again after it as the notice.
`SPENT` says so and says the allowance returns day by day, because a rolling
seven-day ring is not a thing anyone infers from a dead button.

### 2.6 Diminishing Returns

```
applied = floor((base × (NEED_MAX − current) + NEED_MAX / 2) / NEED_MAX)
```

(Integer round-half-up — never floating-point division; §4.2.)

Feeding a starving pet gives the full amount. Feeding a full pet gives
nothing. The curve makes topping off the last 20% cost as many actions as the
first 60%, which naturally spreads care over time and over people.

Worked example with `FEED_BASE = 25000` (25%), from empty:

| Feed | Applied | Hunger after |
| --- | --- | --- |
| 1 | 25.0% | 25.0% |
| 2 | 18.8% | 43.8% |
| 3 | 14.1% | 57.8% |
| 4 | 10.6% | 68.4% |
| 5 | 7.9% | 76.3% |
| 6 | 5.9% | 82.2% |
| 7 | 4.4% | 86.7% |

Seven feeds to get comfortably fed. At a 3-minute per-caretaker cooldown a
lone caretaker needs ~21 minutes of attention to rescue a starving pet — hard
but achievable, which is the intended feel. With four people it takes about
five minutes, bounded by the 45s global cooldown.

### 2.7 Day and Night

The pet keeps a home timezone (`America/Chicago`). Between `SLEEP_HOUR`
(00:00) and `WAKE_HOUR` (06:00) it sleeps — a **six-hour night inside an
eighteen-hour day**:

- Energy recovers; hunger and joy decay at a reduced rate; hygiene is
  unchanged.
- `FEED`, `PLAY`, `CLEAN`, `LULLABY` are unavailable — the pet is asleep.
  `PET` and `MEDICATE` still work.
- A pet with critically low energy during the day will also nap, and
  `LULLABY` will put it down early.

`LULLABY` is unavailable while the pet sleeps for the same reason as the rest:
you cannot put down a pet that is already down. It is worth stating because
its gate reads as an energy threshold, and a sleeping pet's energy is
*climbing* — a nap crosses the daytime gate on its way to `NAP_WAKE_THRESHOLD`.
Gating on energy alone told a caretaker their napping pet was wide awake.

The schedule keeps running through an elder's meditation (§2.8): the fold
still puts the pet down at `SLEEP_HOUR` and wakes it at `WAKE_HOUR`, so its
sleep state stays continuous, but the night recovers no energy and costs no
hunger, and the screen shows the meditation rather than the sleep. With
energy held still, no nap can start.

This gives the game a daily rhythm and — importantly — means the overnight
window is the *least* dangerous time, not the most. Nobody is punished for
sleeping. (A crowded room used to break that promise; ruleset 2 restores it
— §23.1.)

**The night is six hours, not nine, and it crosses midnight.** The old
22:00–07:00 window spent a third of every day in a state where `FEED`, `PLAY`
and `CLEAN` are all refused, and it did so during the evening hours when this
community is most awake — a pet asleep at 22:00 Chicago is asleep from 20:00
on the west coast and from 04:00 across the Atlantic. Three hours move back
into the day, where care can actually land. The costs are stated rather than
discovered: hunger and joy decay about 10% more per pet-day (they decay at
0.4× while asleep, and there is now less asleep), energy about 20% more, and
the caretaker budget's denominator rises with them so every allowance grows to
match — `DAILY_DECAY` derives from the schedule rather than restating it.

The energy economy still holds with margin: a waking day costs
`70 × 6,480 = 453,600` against a night that repays `300 × 2,160 = 648,000`.

**A night that crosses midnight is a real constraint, not a cosmetic one**, and
five places had the old ordering baked in. They are listed because the class of
bug is worth recognising, not because the list is interesting:

- `AWAKE_TICKS_PER_DAY` read `15 * TICKS_PER_HOUR` with `07:00–22:00` in a
  comment beside it. Changing a bedtime would have silently desynced every
  caretaker's weekly allowance from the decay it exists to cover — the budget
  would have gone on describing a day the pet no longer lived.
- `scheduleFor` derived a window's opening phase by visiting `WAKE_HOUR` then
  `SLEEP_HOUR` on each local date and keeping the last one seen, which is only
  chronological while `WAKE_HOUR < SLEEP_HOUR`. With a midnight bedtime, SLEEP
  (00:00) precedes WAKE (06:00) on the same date, and **every window opening
  after dawn would have reported the pet asleep all morning**. Boundaries are
  now sorted before the split rather than during it.
- The sky's segment table and the daily quest's evening check both read
  `SLEEP_HOUR - 1`, which is `-1` at midnight.
- The test schedules computed `SLEEP_HOUR - WAKE_HOUR` for the waking day,
  which is negative.

All five now derive from `AWAKE_HOURS` / `ASLEEP_HOURS` / `HOUR_BEFORE_SLEEP`
in `tuning.ts`, which are wrap-aware. The hours are genuinely tunable now, in
the way §4.1 always claimed every constant in that file was.

**Energy is exempt from §23's community multiplier**, and it is the only need
that is. The multiplier's premise is that a bigger community can supply more
care and should therefore be asked for more. That is true of hunger, hygiene
and joy. It is simply false of energy: `LULLABY` is the only care action that
touches it, it is gated below 25%, and it puts the pet *to sleep* rather than
waking it — so fifty caretakers supply no more rest than two. A player worked
this out unaided and said so before the code did: *"the modifier on care
needed — that doesn't apply to sleep, right? Since you can't actually have
multiple people make him sleep more."*

Scaling it anyway did not merely make energy harder; past about 2.65× it made
it **unsatisfiable**, and then took the rest of the game down with it. A
waking day costs `70 × m × 5,400` energy against a bar of 1,000,000, so above
that point the day cost more than the pet could hold and no night, however
generous, could cover it. The pet made up the shortfall the only way it can,
by napping — roughly five extra hours a day at the 4× cap. And `FEED`,
`PLAY`, `CLEAN` and `LULLABY` are all refused to a sleeping pet, so **the
multiplier raised for a bigger community spent that community's own care
windows**: the fuller the room, the less of the day anybody could reach the
pet at all. The three needs a crowd *can* supply kept climbing while the
hours available to supply them shrank.

Two alternatives were considered and rejected:

- **Scaling sleep recovery to match.** It holds the night-to-day ratio, but
  the ceiling is the bar, not the night: at 4× a waking day costs 1,512,000
  against a 1,000,000 bar, so the pet still cannot stay awake through it
  however perfect the night was. It treats the symptom.
- **Ending the night when the pet is rested rather than at `WAKE_HOUR`** —
  which would also have answered the players' observation that chinchillas
  are crepuscular. It breaks the invariant this section exists to state: a pet
  that wakes at 3am spends the small hours decaying at the full waking rate
  with nobody awake to answer it, and "nobody is punished for sleeping" is
  worth more than the realism. The fixed window stays.

Energy remains a live mechanic without the multiplier, because `PLAY` costs
the pet a flat `PLAY_ENERGY_COST` (§2.5) at every community size — which is
the tradeoff that was always doing the work.

### 2.8 Life Stages

| Stage | Begins at | Behaviour |
| --- | --- | --- |
| `EGG` | Generation start | Incubating. Cannot be interacted with beyond watching. 30 minutes minimum — ends at the `HATCHED` event, whose timing depends on the naming vote (§2.10), which is why every later boundary counts from hatch. The spritesheet's eight-frame incubator sequence plays through. |
| `HATCHLING` | Hatch | Needs decay at 60% rate. A grace period for a newborn. |
| `PUP` | Hatch +1 day | Full decay rate begins. |
| `JUVENILE` | Hatch +3 days | Care quality is sampled here — this window determines the adult form. |
| `ADULT` | Hatch +7 days | Branches on care quality (below). |
| `ELDER` | Hatch +21 days | Faster decay (×1.2), slower regeneration, and an age drain held off by keeping the needs' mean above a hold line that rises daily to 75% (70% for a FRAIL one) (§2.3). From hatch +40 days it meditates for two days (below). |
| `SAGE` | The end of the meditation (ruleset 4) | Adult decay rate again (×1.0), a white beard (§21.9), and a flat, lower hold line: 65%, or 60% for FRAIL (§2.3). Care pays a wisdom bonus and the ascension pays the elder's last caretakers (§13.1). |

A newly hatched pet starts with every need at `NEED_MAX` and full health.

**Adult branching.** `careScore` is the time-weighted mean of the needs mean
across the `JUVENILE` window, accumulated as an exact integer
`(numerator, tickCount)` pair per projection segment via the same arithmetic
series as everything else in §4.5, and evaluated once at the `ADULT`
transition. (Not an EMA — a per-tick EMA has no exact integer closed form and
would force tick-by-tick iteration through the entire four-day window.)
At the transition:

| `careScore` | Form | Visual |
| --- | --- | --- |
| ≥ 75% | `THRIVING` | Bright, sparkles on idle, fastest animations |
| 40–75% | `STEADY` | The default look |
| < 40% | `FRAIL` | Duller palette, slower idle, tires visibly sooner |

The form is cosmetic *plus* a small modifier to decay rates, so a well-raised
pet is genuinely easier to keep alive. It is decided once and never revisited —
so the juvenile window is a real, high-stakes, community-wide test.

**Meditation (ruleset 4).** On day 40 of its life an elder sits down and closes
its eyes for two days (`MEDITATION_STARTS_AT`, `MEDITATION_TICKS`). The two
days are a stasis: needs do not decay, the night recovers no energy, health
neither drains nor heals (§2.3), no sickness sets in, and `FEED`, `PLAY`,
`CLEAN` and `LULLABY` are turned away with `MEDITATING` while a pat and
medicine still get through (§2.5). No want opens over them and a wish that
lapses during them costs no joy (§25). Nothing can go wrong in that time, and
nothing needs doing. When the meditation ends the pet is a `SAGE`, and projection
emits `EVOLVED` with detail `SAGE` on that tick, as for every other stage; the
meditation's first tick emits `MEDITATING`. The status line counts the time
down (§11.7) and both moments push (§12).

When it starts is part of the history, not of age alone. A RULES event at
version 4 or later records its tick on the state (`sageRuleFromTick`, §4.3,
§23.2), and the meditation starts at the later of day 40 and the tick after
it. A generation laid under ruleset 4 has RULES right after its hatch, so it
meditates on days 40–42. Makoto the 2nd is about 46 days old when the rule
ships, so it sits down on the first tick after the leader records ruleset 4,
not on a day it has already lived. A log that never reached ruleset 4 carries
no such field, never meditates, and stays an `ELDER` until it dies.
`stageAt(bornAtTick, tick, sageStartTick)` therefore takes the sage start;
callers holding a state use `stageOf(state, tick)`, which supplies it. The
`meditating` flag is `meditatingAt(state, tick)`, derived and never stored,
and a meditating pet is still an `ELDER`.

**The second day.** From `meditationStartTickOf + TICKS_PER_DAY` to the end of
the meditation a ki aura gathers around the pet (§21.9), the sign that the
change is close. The first day is plain, and the aura stops the tick the pet is
a Sage. `deepMeditationAt(state, tick)` is that window, derived beside
`meditatingAt` and never stored, and `derive` carries it as `deepMeditation`.
Under ruleset 4 it changes nothing in the sim and nothing in the status line.

**Day two is whole and untouchable (ruleset 5).** From ruleset 5
(`RULES_SINCE.DEEP_STILLNESS`) the first tick of day two sets every need to
`NEED_MAX` and health to `HEALTH_MAX`, and cures any sickness (`RECOVERED` is
emitted if it was sick); the stasis then holds it there until the Sage. That
tick is `deepStillnessStartTickOf`: the later of the first tick of day two and
the tick after `PetState.deepStillnessFromTick`, so a pet already in day two
when the rule is recorded is restored at once. `canPerform` rejects every
action on day two, `PET` and `MEDICATE` included, with `DEEP_MEDITATION`,
checked before `MEDITATING` (§13). Day one keeps its rules.

**The Sage's blessing.** An egg laid after a Sage's death carries
`Generation.sageBlessed: true`, pinned at egg-laying like `foodCatalogSize`
(§21.4) and absent on every other egg. Its adult form is decided against lines
ten points lower: `THRIVING` from a 65% `careScore` and `STEADY` from 30%
(`formThresholds(true)`). The Sage's care passes on as a head start in the
fragile childhood, not as immortality.

### 2.9 Ailments

Transient conditions layered on top of needs.

| Ailment | Onset | Effect |
| --- | --- | --- |
| `SICK` | Random chance per tick, weighted by low hygiene and low health; cleared only by `MEDICATE` | Drains health directly. The strongest push-alert trigger. |
| `FILTHY` | Hygiene < 25% | Raises `SICK` onset chance (continuously, via the onset formula). |
| `STARVING` | Hunger < 15% | Cosmetic + alert trigger. |
| `EXHAUSTED` | Energy < 15% | Pet naps involuntarily until energy ≥ 40%. |
| `SAD` | Joy < 20% | Cosmetic + alert trigger. |

Only `SICK` is stochastic. Every other ailment is a pure threshold function
of instantaneous state, derived rather than stored (§4.3) — deliberately
*without* display hysteresis, which would require stored history for a purely
cosmetic flag. The two places on/off asymmetry genuinely matters carry their
own state already: the nap machine (sleep state persists until the 40% wake
threshold) and push-alert re-arming (server-side, §12).

### 2.10 Death, Memorial, Rebirth

On death:

1. The generation is sealed with `diedAt`, `causeOfDeath`, final age, and the
   ranked list of that generation's caretakers by contribution.
2. A `DIED` milestone broadcasts to every connected client. The scene shows
   the gravestone sprite: the one still `dead1` frame, never mirrored, so its
   letters read whichever way the pet was last strolling. This state persists
   for `MOURNING_DURATION` (2 hours) — long enough that people who were
   asleep still see it happened.
3. The memorial wall (`/memorial`) gains a permanent entry.
4. When mourning ends, a new egg appears and begins its 30-minute
   incubation; a naming vote opens with it. Any caretaker may propose a name
   (validated per §8.5) or vote for one. The winner at the end of incubation
   becomes the new pet's name. Ties break toward the earliest proposal; if
   nothing is proposed, the egg waits — incubation extends until the first
   proposal arrives, and that lone proposal wins.
5. Caretakers who were active in the previous generation get
   `generationsSurvived` incremented — a persistent badge of tenure that
   carries across deaths.

Death is a **feature**, and it is the single best re-engagement event the
game has. It should feel like an occasion.

**Twilight.** An elder that is fading should be seen fading, with time to
act. Everything here holds for a Sage too (`isOld` covers both), and none of
it during meditation, when health cannot move. When an elder's health crosses below `FADING_THRESHOLD` (50%) on the
way down, projection emits a `FADING` milestone — a crossing, like
`CRITICAL`, so it fires once per descent. It is a push trigger (§12) and a
feed line, and while an elder's health is below the threshold and its needs
average short of the day's hold line, the status line (§11.7) reads
"Makoto is fading. Health is falling with age." rather than anything about
doing fine, with the day's line and the average beside it (§11.7). Once the
group lifts the average past the line the drift turns and the line says so
("Health is coming back.").

**Farewells.** During mourning any caretaker may leave one farewell for the
generation that has just died. It is one line — 2 to 80 characters, letters,
digits, spaces and ordinary punctuation, NFKC-normalised, screened word by
word against the nickname blocklist (§8.5) save the pet's own name — sent to
`POST /api/farewell`, stored once per
caretaker per generation on the sealed memorial record (a repeat replaces
the earlier one), and rendered only as text nodes. Farewells show under the
gravestone caption on the game screen while mourning lasts, and stay on the
memorial page beside the name, the cause, and the ranking. This is a bounded
exception to §1.3's no-free-text rule, not a chat: one line, once, attached
to a memorial, moderated by the same blocklist as names. If it draws abuse it
becomes a fixed list of phrases.

### 2.11 Social Systems

- **Presence.** A live count of who is watching, and their nicknames.
- **Action feed.** Every action produces an attributed, animated toast in the
  scene: `+18.8% 🍖 — fed by Emilio`. This is the heartbeat of the shared
  experience.
- **Reactions.** Emoji reactions broadcast to everyone. Zero moderation
  surface, high expressiveness.
- **Leaderboards.** Today / this week / all time / this generation, ranked by
  a weighted contribution score (not raw action count, so `PET` spam does not
  top the board). The score for an action is its *applied* magnitude times a
  per-action weight defined in `tuning.ts` (`MEDICATE` and `LULLABY` carry
  flat scores since they are not magnitude-shaped). The current leader wears
  a crown in the presence list.
- **Streaks.** Consecutive days with at least one action, measured in the
  pet's timezone. A pet-day the deep stillness overlaps (§2.8) is excused: it
  neither breaks a streak nor adds to it. The pet greets returning caretakers
  by name.

---

## 3. Architecture

### 3.1 The One Idea

**The pet's state is a pure, deterministic function of its event log and the
current time.** Everything else in this document follows from that.

```
state(t) = project( fold(reduce, snapshot, eventsSince(snapshot)), t )
```

`reduce` and `project` are pure functions in `src/sim/`. They perform no I/O,
call no clock, and consume no global randomness. They are the only place game
rules exist, and they are shared verbatim by the server and the browser.

This yields, without further effort:

| Property | Why it holds |
| --- | --- |
| **Restart-safe** | A pod down for three hours restarts and projects forward to now. Exactly correct, no catch-up code. |
| **Testable** | The entire game is unit-testable with no database, no network, and no fake timers. |
| **Replayable** | Any event log replays to a bit-identical state on any machine. |
| **Client prediction** | The browser runs the same `project()` between server pushes, so meters drain smoothly at 60fps while the server pushes rarely. |
| **Auditable** | "Why did it die?" is answerable by replaying the log. |

### 3.2 Layers

```
┌──────────────────────────────────────────────────────────────┐
│  src/app       Next.js App Router — routes, RSC, handlers    │
├──────────────────────────────────────────────────────────────┤
│  src/game      Canvas render engine + scene (browser only)   │
├──────────────────────────────────────────────────────────────┤
│  src/server    Mongo repos · Redis · tick engine · identity  │
│                · rate limiting · push       (server only)    │
├──────────────────────────────────────────────────────────────┤
│  src/sim       PURE. No I/O, no clock, no RNG, no React.     │
│                Imported by every layer above. Imports none.  │
└──────────────────────────────────────────────────────────────┘
```

**Dependency rule, enforced by lint:** `src/sim` imports nothing from the
other three. `src/game` imports only `src/sim`. `src/server` imports only
`src/sim`. Violations fail CI.

### 3.3 The Tick Authority

Exactly one process may advance simulated time and emit system events
(`EVOLVED`, `FELL_ASLEEP`, `BECAME_SICK`, `DIED`).

Leadership is a Redis lease: `SET mgc:tick-leader <podId> NX PX 15000`,
renewed each tick by the holder. The leader runs the tick loop on a
`TICK_INTERVAL` timer. On loss of leadership the loop stops immediately.

Production runs **one replica** — a single global pet needs no horizontal
scale, and one replica removes an entire class of problems. The lease exists
anyway because it makes rolling deploys and any future replica bump correct
*by construction*: because projection is deterministic and keyed to absolute
tick index, a gap in leadership of any duration causes zero drift. The new
leader simply projects forward and emits whatever system events the interval
implies.

### 3.4 Write Path

```
POST /api/care
  → verify caretaker cookie (HMAC)
  → Redis token bucket: per caretaker, per IP        → 429 if exhausted
  → acquire mgc:write (Redis lock, ~ms hold) ────────┐
  → load current state (Redis-cached, Mongo fallback)│
  → project() to now                                 │  serialized
  → sim validates the action                         │  critical
      (awake? cooldowns? budget? ailment?) → 409     │  section
  → append CareEvent to Mongo, assigning seq         │
  → reduce() into Redis snapshot                     │
  → PUBLISH to Redis channel ────────────────────────┘
  → every pod fans out over SSE to its connected clients
```

The Mongo append is the durability point. Everything after it is derived and
can be rebuilt.

The `mgc:write` lock serializes the read→validate→append→reduce→publish
section; the tick leader emits its system events under the same lock. Without
it, two concurrent care requests (Next handlers run concurrently even in one
pod, and two pods coexist during a rolling deploy) would both project from the
same base state, double-apply past the diminishing-returns curve, and race
each other writing `mgc:state`. An in-process queue is not sufficient
precisely because of the rolling-deploy overlap.

Each event carries a per-generation monotonic `seq`, assigned inside the
lock. `seq` — not `tick` — is the canonical fold order: multiple events can
share a tick, and replay determinism requires a total order.

**Nothing avoidable happens between acquiring the lock and releasing it.**
This is the one section the entire fleet queues behind, so a round trip spent
here is a round trip every caretaker waits for. Three used to be spent
needlessly, and are not any more:

- the advance's events are appended with a single ordered `insertMany` rather
  than one insert per event, so a tick that crosses three milestones pays one
  round trip instead of three;
- the new hot state and every broadcast go out as one Redis pipeline. A
  pipeline executes in order, so the state is still committed before the
  messages announcing it — the property the sequential awaits were there for,
  kept without the round trips;
- whether to write a snapshot is decided from `mgc:snapshot-tick` (§6.2)
  rather than by asking Mongo for the newest snapshot every time.

The hold is milliseconds, and it should stay that way: anything that can be
computed before the lock, or written after it, belongs outside it.

---

## 4. Simulation Core

`src/sim/` — the heart of the project. Held to the highest standard in the
codebase.

### 4.1 Modules

| File | Contents |
| --- | --- |
| `model.ts` | `PetState`, `Needs`, `LifeStage`, `AdultForm`, `Phase`, `Ailment`, `Generation`. Types only. |
| `tuning.ts` | Every constant in the game. One file. No magic number lives anywhere else. |
| `events.ts` | The discriminated union of all events, `CareEvent | SystemEvent`, plus zod schemas for wire validation. |
| `reduce.ts` | `reduce(state, event): PetState` — pure, total, exhaustive over the union. |
| `project.ts` | `project(state, toTick): PetState` — advances simulated time. |
| `validate.ts` | `canPerform(state, action, ctx): Result` — the single authority on whether an action is legal. Used by the server to reject and by the client to grey out buttons. |
| `derive.ts` | `derive(state): DerivedState` — ailments, mood, animation key, alert level, vitality (whether low health is climbing back or not). Everything presentational. |
| `rng.ts` | Seeded `mulberry32`, keyed by `(generationSeed, tickIndex, purpose)`. |
| `score.ts` | Contribution scoring, the `careScore` accumulator, and the caretaker budget rings. |

### 4.2 Integers, Not Floats

All need values are integers in `[0, NEED_MAX]` with `NEED_MAX = 1,000,000`
(display divides by 10,000 for a percentage). Health is an integer in
`[0, HEALTH_MAX]` with `HEALTH_MAX = 10¹²` (raw units, §2.3 — scaled so its
drain formula never divides). All rates are integers: the need scale is
chosen so per-tick rates land at ~60–90, where the stage/phase/form
multipliers round to integers with negligible error. The multiplied-out
rates live in a precomputed integer table in `tuning.ts` — the table is the
single source of truth the simulation reads; the multipliers are its
documentation. Nothing in `src/sim` performs floating-point arithmetic on
state, and every quantity stays far inside 2⁵³.

Floating point would make replay determinism depend on JS engine rounding,
make test assertions approximate, and let values drift by epsilon over
millions of ticks. Integers make every test an exact equality and make
"the client and server agree" a provable property rather than a hope.

Display divides by 1000 for a percentage.

### 4.3 Stored vs. Derived

**Stored** (the minimum that cannot be recomputed): needs, `healthRaw`,
phase, adult form, `bornAtTick`, `lastEventTick`, `sleepState`,
`sick`, the `careScore` accumulator pair (§2.8), the caretaker budget rings
(§2.5), generation identity and seed, and the rule starts the log cannot
derive from time: `elderRampFromTick` (§2.3) and `sageRuleFromTick` (§2.8).
The second is stored because a RULES version carries no time, and the
meditation of a pet already past day 40 has to start from when the rule
arrived.

**Derived** (never stored, computed by `derive.ts` and `model.ts`): the stage
(`stageOf`, from `bornAtTick` and the sage start), whether the pet is
meditating (`meditatingAt`), every ailment except `SICK`, mood, animation
key, alert level, "is the pet busy", cooldown remainders.

The original project stored animation frames as game state
(`Status.CLONE1..4`). That class of bug is structurally impossible here: the
renderer receives an animation key from `derive.ts` and the state type has no
field capable of holding one.

### 4.4 Determinism Rules

Enforced by lint rules and by review:

1. No `Date.now()`, no `new Date()`, no `performance.now()` in `src/sim`.
   Time enters only as an explicit `tick` parameter.
2. No `Math.random()`. Randomness comes from `rng(seed, tick, purpose)`,
   which is a pure function of its arguments.
3. No mutation of inputs. `reduce` and `project` return new objects.
4. Exhaustive switches with a `never` check on the default branch, so adding
   an event variant is a compile error until it is handled.

### 4.5 Projection

Time is quantised into ticks of `TICK_SECONDS` (10s):

```
tickIndex = floor((unixMs − GENESIS_EPOCH_MS) / (TICK_SECONDS × 1000))
```

`GENESIS_EPOCH_MS` is a fixed constant recorded on the generation document —
it anchors the RNG keys, the day/night boundaries, and cross-restart
consistency. Nothing else in the system defines time.

`project(state, toTick, ctx)` advances from `state.lastEventTick` to
`toTick`. `ctx` carries the **phase schedule** — the precomputed list of
sleep/wake boundary ticks. The only timezone-aware code in the project lives
in one `src/server` module that generates this schedule; it ships to clients
in `hello` and `snapshot`. `src/sim` contains no timezone logic, no `Intl`,
and no locale data — a DST transition is just two odd boundary ticks a year,
handled for free.

**The reference semantics is an exact per-tick integer fold** with a pinned
step order (stage evolution → schedule sleep/wake sync → decay/recovery →
nap transitions → CRITICAL crossings → careScore accumulation → sickness
draw → health drain and death check). Each tick is a pure function of the
previous tick's state and the absolute tick index, so path independence
holds by construction and every replay is bit-identical. No per-tick
rounding exists anywhere — all rates are integers (§4.2).

The reference is also the implementation. The cost is O(elapsed ticks) at
~20 integer operations per tick, and every real workload is far below the
threshold of caring: the client projects a few ticks per frame; the server
projects seconds of gap; a cold restart after three hours is ~1,080 ticks;
replaying an entire 30-day generation is ~260k ticks — milliseconds. The
worst possible live gap is bounded by death itself (an untended pet's state
freezes within ~2 days). Because need decay is piecewise-linear between
state-change boundaries, closed-form per-segment arithmetic series exist as
an optimization path — but any such optimization must property-test equal to
the per-tick reference, and none is warranted at these scales.

The SICK onset draw is keyed by absolute tick index (§4.4), so the stream is
path-independent by construction — projection granularity cannot change
which tick gets sick.

The property test in §16 asserts all of this at once:

```
project(project(s, a, ctx), b, ctx) === project(s, b, ctx)      for all a ≤ b
```

If that ever fails, the segmentation is wrong. It is the single most important
test in the codebase.

---

## 5. Tuning

All values live in `src/sim/tuning.ts`, which is the authority; this block
is its summary. §16 describes the tests that hold the *design intent*
invariant while these are tuned.

```
TICK_SECONDS            = 10          ; 8640 ticks per day
NEED_MAX                = 1_000_000   ; display /10_000 → percent
CRITICAL_THRESHOLD      = 200_000     ; 20%

decay per tick, awake, PUP..ADULT (need units):
  hunger                = 90          ; 100% → 20% in ~24.7h nominal ← the pacesetter
  joy                   = 80          ; ~27.8h
  energy                = 70          ; ~31.7h
  hygiene               = 60          ; ~37.0h

multipliers (inputs to the precomputed integer rate table, §4.2):
  asleep: hunger, joy   = ×0.4 ; hygiene ×1.0 ; energy decays 0
  energy asleep         = +300/tick recovery (0 → ~97% over a 9h night)
  stage: HATCHLING ×0.6 ; PUP/JUVENILE/ADULT ×1.0 ; ELDER ×1.2
  form:  THRIVING ×0.9  ; STEADY ×1.0 ; FRAIL ×1.15

health (raw units; HEALTH_MAX = 10¹²):
  HEALTH_DRAIN_PER_NEED = 550         ; × Σ max(0, CRITICAL_THRESHOLD − need), per tick
                                      ; worst case 4.4×10⁸/tick → ~6.3h from full
                                      ; under total deprivation
  HEALTH_DRAIN_SICK     = 120_000_000 ; per tick untreated, equal to HEALTH_REGEN: it
                                      ; cancels an adult's regen, and kills from full in
                                      ; ~23h where nothing regenerates (a critical need)
                                      ; or ~31h for an elder at full vigour — an
                                      ; overnight onset leaves the day shift a real
                                      ; chance to answer the push alert
  HEALTH_DRAIN_AGE      = 12_000_000  ; per tick, ELDER and SAGE only, × (1 − vigour):
                                      ; zero with the needs' mean at the hold line, full
                                      ; a band below it (~9.6 elder days from full when
                                      ; fully neglected)
  ELDER_HOLD_START      = 600_000     ; the hold line on ramp day 0
  LEGACY_ELDER_HOLD_MEAN = 600_000    ; the flat rule histories from before the ramp fold
                                      ; by; frozen apart from the ramp's tuning
  ELDER_HOLD_STEP       =  25_000     ; the line rises this much each ramp day…
  ELDER_HOLD_CAP        = 850_000     ; …to this ceiling, reached on day 10 (rulesets 1 and 2;
                                      ; 750_000 on day 6 from ruleset 3, 700_000 for FRAIL)
  ELDER_BAND            = 100_000     ; how far under the line vigour falls to 0
  SAGE_HOLD_MEAN        = 650_000     ; a Sage's flat line (ruleset 4); 600_000 for FRAIL
  HEALTH_REGEN          = 120_000_000 ; per tick, only when nothing is critical
                                      ; (~23h from zero to full); adults only
  HEALTH_REGEN_ELDER    =  30_000_000 ; per tick, ELDER or SAGE with vigour 1 and nothing critical
                                      ; (~4 days from zero to full)
  FADING_THRESHOLD      = 50% health  ; an ELDER crossing below it is fading (§2.10)

action base magnitudes (need units):
  FEED                  = 250_000     ; 25%
  PLAY                  = 220_000     ; joy
  PLAY_ENERGY_COST      =  60_000     ; energy cost paid by the pet (§2.5)
  CLEAN                 = 300_000
  LULLABY               = 150_000     ; energy
  PET                   =  40_000
  MEDICATE              = clears SICK, +5% healthRaw flat
                          (not subject to diminishing returns)

caretaker budget (§2.5):
  CARETAKER_WEEKLY_BUDGET_DAYS = 4    ; applied restoration per (caretaker, need)
                                      ; per rolling 7 pet-days ≤ 4 × dailyDecay(need)

contribution weights (§2.11): per-action multipliers on applied magnitude;
  MEDICATE and LULLABY score flat amounts. Values live in tuning.ts.

SICK onset per tick (exact integer threshold vs a uint32 draw):
  base                  = 1 / 30000   ; ≈ once per 3.5 days at full hygiene
  × (1 + 4 × filthiness) where filthiness = (1 − hygiene/NEED_MAX)
  × 3 if healthRaw < 40% of HEALTH_MAX

sleep/nap thresholds:
  EXHAUSTED (nap onset) = 150_000 ; nap/lullaby sleep ends at 400_000
  LULLABY daytime gate  = 250_000 ; PLAY energy gate 100_000

SLEEP_HOUR = 22, WAKE_HOUR = 7, TZ = America/Chicago
MOURNING_DURATION = 2h
INCUBATION_TICKS = 180 (30 min minimum; extends until the first name proposal)
```

**The health constants were tuned against the §16.2 dial tests, not derived
by hand** — measured on the committed seeds: pure-neglect death at 45.6h,
sickness-accelerated death at 41.1h. Encoding the difficulty dial as an
executable assertion means retuning can never silently violate the design
intent.

Note that the headline "~24h to critical" is the *nominal always-awake*
number. With the sleep multipliers in effect, the lived window depends on
the start phase: a full PUP untouched from `WAKE_HOUR` goes hunger-critical
at ~30h. The §16.2 tests pin the start phase for exactly this reason.

---

## 6. Persistence

MongoDB is the durable source of truth. Redis is the realtime layer and cache.
Neither is optional; each has a distinct job and neither substitutes for the
other.

### 6.1 MongoDB — database `makotogotchi`

| Collection | Purpose | Key indexes |
| --- | --- | --- |
| `generations` | One document per pet lifetime. Identity, seed, birth, death, cause, final stats, ranked caretakers. | `{ ordinal: -1 }`, `{ diedAt: 1 }` |
| `events` | **Append-only.** Every care and system event, with `generationId`, `seq`, `tick`, `caretakerId`, `action`. `seq` is per-generation monotonic (assigned under the write lock, §3.4) and is the canonical fold order. `applied` and `needsAfter` are stored too, but as **denormalized display fields** for feeds and audit only — `reduce()` recomputes the authoritative applied value from in-order state. Never updated, never deleted. | `{ generationId: 1, seq: 1 }` **unique**, `{ caretakerId: 1, at: -1 }`, `{ at: -1 }` |
| `snapshots` | Periodic materialised `PetState` per generation, written every `SNAPSHOT_INTERVAL` (5 min) and on every system event. Bounds replay cost. | `{ generationId: 1, tick: -1 }` |
| `caretakers` | Identity, nickname, totals, per-action counts, streak, `generationsSurvived`, coins. | `{ _id }`, `{ nickname: 1 }` unique sparse, `{ score: -1 }` |
| `contributions` | Pre-aggregated per `(caretakerId, generationId, day)` rollups backing the leaderboards. | `{ generationId: 1, score: -1 }`, `{ day: 1, score: -1 }` |
| `pushSubscriptions` | Web Push endpoints and keys, per caretaker. | `{ caretakerId: 1 }`, `{ endpoint: 1 }` unique |
| `nameVotes` | Proposals and votes for the incubating generation. | `{ generationId: 1, nameLower: 1 }` unique |
| `roomState` | One communal document: owned cosmetics, the worn one, and installed decor (SPEC §13.2). | singleton `_id: "room"` |

Recovery is `latest snapshot → fold events after it → project to now`. With a
5-minute snapshot interval, the global cooldowns bound worst-case replay at
roughly 50–60 events.

### 6.2 Redis

Shared cluster instance. **Every key and every pub/sub channel is prefixed
`mgc:`.** The app also uses a dedicated logical DB index, but note that DB
indexes do *not* partition pub/sub — channels are global to the instance —
so the prefix is what actually prevents collision and must never be relaxed.

| Key | Type | Purpose |
| --- | --- | --- |
| `mgc:state` | string (JSON) | Hot snapshot of current `PetState`. Read path for SSE connects. |
| `mgc:snapshot-tick` | string | Tick of the newest snapshot on disk. Bookkeeping for one decision — whether the write path owes another snapshot — which was previously a sorted Mongo query on *every* advance, inside the fleet-wide write lock. Written only after a snapshot actually lands, so a pointer can never suppress a snapshot that was never taken. Losing it costs one read, which then refills it. |
| `mgc:events` | pub/sub channel | Cross-pod fanout. |
| `mgc:tick-leader` | string w/ PX | Leader lease (§3.3). |
| `mgc:presence` | sorted set | `caretakerId\|connectionId → lastSeen`. Pruned by score on read, then counted unique by caretaker. Keyed per open stream, not per caretaker: one caretaker holds several at once (a refresh overlaps two, a second tab is ordinary), and a caretaker-keyed set lets the first stream to close evict someone who is still watching. |
| `mgc:rl:{scope}:{id}` | string w/ TTL | Token buckets. |
| `mgc:cd:{action}` | string w/ TTL | Global action cooldowns. |
| `mgc:cd:{caretaker}:{action}` | string w/ TTL | Per-caretaker cooldowns. |
| `mgc:lb:{window}` | sorted set, TTL | Cached leaderboards. |

Redis holding no unique durable state is a deliberate invariant: **flushing
Redis must cost nothing but a cold cache.** Anything that would be lost
permanently belongs in Mongo.

**Every connection registers an `error` listener at construction.** ioredis
reconnects on its own and every caller here already tolerates a failed round
trip — the tick loop retries next interval, the write lock throws and the
request 500s, the room cache falls back to its TTL. None of that survives the
`error` event itself: EventEmitter rethrows an unhandled `error` as an
uncaught exception, so a blip the client was about to recover from instead
takes the pod down. The recovery exists; listening is what lets it run.

---

## 7. Realtime Protocol

### 7.1 Transport

Server-sent events, one endpoint, `GET /api/stream`. Actions travel up as
ordinary `POST` requests. This keeps the app a pure Next.js App Router
deployment with `output: "standalone"` and no custom server, and gives
automatic reconnection with backoff for free.

Server → client only needs to be a stream; client → server only needs to be
discrete commands. SSE fits the shape exactly, and WebSockets would buy
nothing for the cost of a custom server.

### 7.2 Events

| Event | Payload | When |
| --- | --- | --- |
| `hello` | `{ caretakerId, nickname, serverNowMs, tickSeconds, genesisEpochMs, phaseSchedule, presence, purse }` | On connect. Lets the client align its clock and project locally (§4.5), and hands it the presence count its own connect produced (§7.4) and its own opening balance (§13.1). |
| `snapshot` | Full `PetState` + generation metadata + `phaseSchedule` refresh | On connect, and every 30s as reconciliation. |
| `care` | `{ action, caretaker, applied, needsAfter, tick }` | Every care action, by anyone. Drives the attributed toast. |
| `milestone` | `{ kind, detail }` — `HATCHED` (detail carries the voted name), `EVOLVED`, `BECAME_SICK`, `RECOVERED`, `CRITICAL`, `SLEPT`, `WOKE`, `DIED` | System events. |
| `minigame` | `{ phase: start\|score\|finish, caretakerName, score?, applied? }` | The live Dust Dash spectacle (SPEC §13.3). |
| `presence` | `{ count, caretakers[] }` | Throttled to at most once per 2s, leading **and** trailing (§7.4). |
| `react` | `{ emoji, caretaker }` | Emoji reactions. |
| `purse` | `{ caretakerId, coins, inventory }` | Whenever a caretaker's coins or pack change, from any cause. **Delivered only to that caretaker** — see below. |
| `secret` | `{ mood: party \| stars }` | Someone entered the ancient code (§26). Unattributed by construction, and never logged. |
| `:ping` | comment frame | Every 15s. Keeps intermediaries from reaping an idle stream. |

**`purse` is the one message that is not for the room.** Everything else on
this channel is public by nature — the pet, the room, who acted, who is
watching — and the hub is built to match: one Redis subscription per process,
fanned out to every local client (§7.1). A balance is per caretaker, so rather
than give each caretaker a channel of their own — which would cost one
subscription per connected caretaker, the exact thing the hub exists to avoid
— the purse rides the shared channel and `/api/stream` drops the ones that are
not its own connection's before they reach the wire. The predicate is pure and
lives beside the message types (`deliverableTo` in `engine/messages.ts`) so the
boundary can be tested without a socket. Anything added later that is
per-caretaker obeys the same rule.

**Caches are kept coherent by the same channel.** The room rides a short
TTL in front of Mongo, and a writer can only ever drop its *own* copy — so
before this, every other replica went on serving the old room until its TTL
ran out, while the `room` message announcing the change was already reaching
those replicas' clients. The cache was contradicting a broadcast the browser
had in hand.

Each process therefore subscribes at **boot**, not on its first SSE client:
the hub attaches lazily, so a replica serving only `/api/state` would never
have heard the message at all. And it takes the room *off the message* rather
than dropping its copy and re-reading — the payload is what `roomState`
produced on the writer, so a drop-and-reread would turn every room change
into one Mongo read per replica. That was tolerable when the room changed on
a funding; it is not now that every vote on the day's ballot changes it
(§22.9).

Two replicas announcing at the same instant can deliver out of order, so one
may briefly hold the older of two rooms. That is accepted: the next
announcement corrects it and the TTL bounds it — the same staleness the
cache already tolerated, minus the read.

The purse is published by the **mutation**, never by its callers. Coins and
pack contents are written in exactly five places — `recordContribution`,
`creditCoins`, `spendCoins`, `consumeItem`, `refundItem` — and each publishes
the resulting purse itself. Publishing from the nine or so call sites instead
would mean a balance that quietly stopped being live wherever one was missed,
and a stale balance looks exactly like a working one.

### 7.3 Cloudflare Considerations

The stream sets `Content-Type: text/event-stream`, `Cache-Control: no-cache,
no-transform`, `Connection: keep-alive`, and `X-Accel-Buffering: no`. A
Cloudflare cache rule bypasses `/api/*` entirely (§19). The 15s heartbeat
keeps the connection under Cloudflare's idle timeout. Compression is disabled
on this route — a buffering compressor would defeat streaming.

### 7.4 Client Reconciliation

The client keeps the last authoritative state and its tick, and runs
`project()` locally each frame to animate needs draining.

Every state-bearing message carries its tick, and ordering is enforced by the
client: a `snapshot` or `care` event older than the client's current
authoritative tick is discarded (SSE delivery and the 30s snapshot cadence
can interleave — a stale snapshot must never rewind the meters). Remote
`care` events — everyone's, not just the local actor's — are applied through
the same `reduce()`, so other people's actions move the meters immediately
rather than at the next snapshot. The local actor's own actions apply
optimistically and are corrected by the next non-stale snapshot if the server
disagreed. Hard resets happen only on non-stale snapshots.

**The 30s cadence is the pod's, not each client's.** Nothing in a snapshot
belongs to its recipient — state, derived view, clock alignment, phase
schedule and room are all generation-scoped — so one ticker per process builds
the payload, serializes it once, and hands the same bytes to every stream it
holds (`src/server/stream/snapshots.ts`). On a per-client timer the cost of
reconciliation scaled with the audience: a thousand watchers meant a thousand
Redis reads, a thousand projections, a thousand phase schedules and a thousand
JSON encodes per cycle, all computing the identical answer. Reconciliation
should cost what the pet costs, and there is one pet.

This is the hub's argument (§7.2 — one Redis subscription serves a thousand
clients) applied to the half of the stream the hub never covered, because
these messages are produced locally rather than received. The ticker runs only
while a stream is attached, so an idle replica behind the balancer costs
nothing.

Clock skew is handled by tracking the offset between the local clock and the
`serverNowMs` in `hello`, refreshed on every snapshot. The client never trusts
its own wall clock in absolute terms.

Alignment is against the server's *wall clock*, never against `serverTick`. A
tick index is floored, so the instant a tick begins and the instant a snapshot
is cut are up to a whole tick apart; treating the two as the same moment puts
the corrected clock up to ten seconds behind the server, which is enough to
hold a button locked after its cooldown bar has visibly emptied.

Every time-driven part of the UI reads that one corrected clock, in fractional
ticks: the local projection floors it, cooldown bars use it whole. A component
must not re-derive the current tick from `Date.now()` and `genesisEpochMs` on
its own — a second clock is a second answer.

Presence follows the same rule as state: a client's opening view arrives with
its own connect, in `hello`, computed after that stream has joined the
presence set. It must never be learned from a broadcast instead — a connect
that waited for one would show zero whenever it lost the throttle window,
which is exactly what a refresh does, since the reload and the old stream's
teardown race inside the same window.

The `presence` broadcast is throttled to one message per 2s across all pods,
**leading and trailing**. The first change in a window publishes at once; the
rest fold into a single publish when the window closes. Leading-only
throttling drops the losers outright, and since a burst always *ends* on a
loser, the final count — the true one — is the one guaranteed not to be sent,
leaving every other screen stale until some later change or 15s heartbeat
happens to win. The payload is read fresh from Redis at publish time, so
nothing is queued but the fact that something changed, and a coalesced burst
loses no information. The trailing timer runs a full window rather than the
guard's remaining TTL, which bounds staleness at two windows.

---

## 8. Identity, Rate Limiting, and Abuse

### 8.1 The Caretaker Cookie

First request without a valid cookie mints a caretaker:

```
mgc_ct = <caretakerId>.<HMAC-SHA256(caretakerId, CARETAKER_SECRET)>
HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age=1 year
```

No login, no email, no PII. The HMAC makes the ID unforgeable, so contribution
totals, cooldowns, and streaks cannot be spoofed by editing a cookie.

The `caretakers` document is designed so an Authentik `sub` can be attached
later as an optional field, with a verified badge — additive, not a rewrite.

**Linking a device.** A caretaker is a cookie, and a person has several
devices. A **named** caretaker (§8.5) may mint a link code — `POST
/api/link` — six characters from an alphabet without look-alikes, stored in
Redis against the caretaker id for ten minutes, single use. Entered on
another device — `POST /api/link/claim` — the code is consumed and that
device's cookie is replaced with the signed cookie of the linked caretaker,
so both devices are one person from then on: one nickname, one purse, one
streak, one budget, one vote. The device's previous cookie is simply
abandoned; whatever it did stays attributed to the anonymous id it had.

This keeps all three things true at once. Reuse: any device joins in
seconds. No impersonation: the code exists only on a device already caring
as that person, and dies in ten minutes or on first use, so knowing a
nickname claims nothing. Anonymity: no email, password or account is
involved, and the cookie stays HttpOnly and signed, so a code never becomes
a credential anyone keeps. Only named caretakers can mint — theirs is the
only identity worth carrying across, and it keeps the feature out of idle
hands. The per-address rate limit (§8.2) and the code space (31⁶) make
guessing one impractical inside its lifetime.

**The entry point has to say what linking is for**, or the feature sits
unused and the population keeps counting devices. "Use this name on another
device" read as a convenience nobody needed. The real case is about the
player: a caretaker *is* a cookie, and a score, a purse, a pack and a streak
all hang off it, so a second device does not extend you — it halves you. Two
part-scores, two part-streaks, and a name each, because nicknames are unique.
The room getting an honest head count (§23.1) is the side effect, not the
pitch; asking people to link for the sake of a number they cannot see would
be asking them to do the game a favour.

### 8.2 Rate Limiting

Redis token buckets, checked in order, cheapest first:

| Scope | Limit | Catches |
| --- | --- | --- |
| Per IP (`CF-Connecting-IP`) | 60 requests / min | Cookie-clearing loops, crude floods |
| Per caretaker | 30 actions / min | Ordinary abuse |
| Per caretaker per action | The cooldowns in §2.5 | Game pacing |
| Global per action | The cooldowns in §2.5 | Crowd pacing |

Exceeding a limit returns `429` with `Retry-After`. Exceeding a *cooldown*
returns `409` with the remaining time — a different thing, and the UI says so
differently ("Makoto is still eating", not "slow down").

**Every route is metered, and the meter lives in one place.** The buckets are
taken by `rateLimit` in `src/server/http.ts`, never re-typed in a handler: a
limit copied into fifteen files is a limit that is eventually missing from
one, which is exactly what had happened — four routes enforced this section
and thirteen did not, among them the write-locking `/api/play`, the
coin-spending `/api/shop/contribute`, and the `$group`-aggregating
`/api/leaderboard`.

A route declares what it costs rather than which buckets to take:

- **`read`** answers from the stores and takes the per-address bucket alone.
  Several fire on one page load; they are shared work, not an allowance.
- **`write`** changes something — appends to the log, moves coins, publishes
  to every open stream — and takes the per-caretaker bucket on top. The scope
  carries the caretaker to charge, so a write cannot be metered without one.

Two deliberate exceptions, both about metering what a request actually costs:

- `/api/play`'s `score` phase is a 2s progress heartbeat that mostly no-ops
  behind the room-wide broadcast guard. It pays the address bucket only —
  charging a caretaker's action allowance would let the longest game spend its
  whole budget on progress reports. `start` and `finish` pay in full.
- `/api/stream` takes the bucket *as well as* the §8.3 cap. The cap bounds how
  many streams an address holds; it says nothing about how fast it may open
  them, so an open/close loop stays under the cap forever while paying the
  stores a full connect each time round. The bucket bounds rate, the cap
  bounds concurrency.

Both budgets are read from `env()` (`RATE_LIMIT_PER_IP`,
`RATE_LIMIT_PER_CARETAKER`) for the reason `MAX_STREAMS_PER_IP` is: the e2e
suite drives the entire application from 127.0.0.1, where production sees a
crowd. The defaults are the numbers in the table above, and a budget is
expressed per minute — the bucket holds a minute's worth and refills at
exactly that rate, so burst and sustained rate cannot drift apart.

### 8.3 Connection Limits

Max concurrent SSE streams per IP (default 5), so one client cannot pin
resources by opening hundreds of streams. Exceeding it returns `429`.

**The count is held in Redis, across the whole fleet.** A per-process count
is not a smaller version of this rule, it is a different and worse one: with
N replicas behind a load balancer each pod starts counting that address from
zero, so the real ceiling is N × the limit and the guard *relaxes as the game
scales*. `src/server/streamcap.ts`, keyed `streams:<ip>`.

The shape is presence's (§2.11): a sorted set of open connection → last
heartbeat, pruned by age on read, refreshed by the same 15s ping that
refreshes presence. A plain INCR/DECR counter cannot survive a pod dying
mid-stream — its decrements never run, and the address stays locked out
until somebody clears the key by hand. Here an abandoned stream merely stops
being refreshed and ages out. Prune, count and claim happen in one Lua call,
because two streams opening at once would otherwise both read a count below
the limit and both be let in.

### 8.4 Trusting Client Input

Nothing from the client is trusted beyond the action name. Magnitudes,
timestamps, and resulting state are computed server-side by `src/sim` and
never read from the request. Every request body is parsed by a zod schema at
the boundary; a parse failure is a `400`, never a coercion.

### 8.5 Nicknames

Optional, 2–16 characters, `[\p{L}\p{N} _-]` only, NFKC-normalised, uniqueness
enforced case-insensitively, screened against a blocklist. Rendered as text
nodes — never as HTML, never via `dangerouslySetInnerHTML`. Changeable once
per 24h.

---

## 9. HTTP API

All handlers are Next.js App Router route handlers under `src/app/api/`.
All request bodies are zod-validated. All responses are typed.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/stream` | SSE. §7. |
| `GET` | `/api/state` | One-shot current state. For first paint and for clients without `EventSource`. |
| `POST` | `/api/care` | `{ action, itemId? }` → performs a care action. `200` / `409` (illegal or cooling down) / `429` (rate limited). A `200` carries `itemKept: true` when a consumable was handed back because the action moved nothing (§13.2). |
| `POST` | `/api/react` | `{ emoji }` → broadcasts a reaction. |
| `POST` | `/api/konami` | Empty body → broadcasts the §26 spectacle to the whole room, every time. `200 { mood }`; only the shared rate limiter can refuse it. |
| `GET` | `/api/leaderboard` | `?window=today|week|all|generation` |
| `GET` | `/api/memorial` | Paginated past generations. |
| `POST` | `/api/link` | Mint a ten-minute, single-use device link code for the caller (§8.1). `403` unless the caller is named. |
| `POST` | `/api/link/claim` | `{ code }` → consumes the code and sets this device's cookie to the linked caretaker (§8.1). `404` for an unknown or spent code. |
| `GET`/`POST` | `/api/farewell` | The farewells left for the generation in mourning; `{ text }` leaves or replaces the caller's own (§2.10). `409` outside mourning. |
| `POST` | `/api/nickname` | `{ nickname }` → sets or changes it. |
| `POST` | `/api/name-vote` | `{ propose? , voteFor? }` → naming vote during incubation. |
| `GET` | `/api/push` | VAPID public key + this caretaker's subscription status. |
| `POST` | `/api/push` | Stores a Web Push subscription. |
| `DELETE` | `/api/push` | Removes one by endpoint. |
| `GET`/`POST` | `/api/shop` | Catalog + balance; buy an item or switch the worn cosmetic. |
| `POST` | `/api/play` | Minigame protocol: `start` / `score` / `finish` (SPEC §13.3). |
| `GET` | `/health` | `{ status: "ok" }` — liveness/readiness. Never touches the database. |
| `GET` | `/ready` | Verifies Mongo and Redis reachability. Readiness probe. |

`/health` deliberately does not check dependencies: a liveness probe that
fails on a transient database blip causes a restart loop that makes the outage
worse. `/ready` is where dependency checks belong.

---

## 10. Render Engine

`src/game/` — a small, dependency-free Canvas2D engine. No Pixi, no Phaser.
The scene is one room with one pet, some particles, and floating toasts; a
purpose-built ~500-line engine is less code than the glue a framework would
need, and it is fully unit-testable.

### 10.1 Modules

| File | Purpose |
| --- | --- |
| `engine/loop.ts` | Fixed-timestep accumulator driving `update(dt)` at 10Hz, decoupled from `render(now)` on a 15fps cadence of its own. Parks itself while the document is hidden **or** the window is unfocused. |
| `engine/atlas.ts` | Sprite atlas: loads the sheet with retry, exposes named frames, blits them with integer-snapped bottom-center anchoring. |
| `engine/particles.ts` | Pooled particle system — dust puffs, sparkles, hearts, Zs, crumbs. |
| `engine/layer.ts` | `layer(ctx, draw)` — the only sanctioned way to stack canvas state. `save()`, then `draw()` in a `try`, then `restore()` in the `finally`. |
| `engine/digest.ts` | `SceneContext`, the slice of the 2D API the scene uses, and `DigestContext`, a recording stand-in that hashes a frame instead of drawing it. What lets `Room.render` skip a frame identical to the one on the canvas. |
| `anim/machine.ts` | Declarative animation state machine: `animKey → clip`, with transition rules, one-shot clips that return to idle, and interruption priorities. Pure and unit-tested. |
| `anim/clips.ts` | Clip definitions: frame list, frame duration, loop mode. |
| `scene/room.ts` | Composes the scene from state. |
| `scene/toasts.ts` | Floating attributed action toasts. |

Three rules the scene lives by, all learned the hard way:

**Nothing paints faster than the art needs, and nothing paints unwatched.**
`update()` is a 10Hz fixed step, the fastest clip in the game is the butterfly
at `frameMs: 130`, and the pet's own clips run 800–2000ms a frame. Painting
that sixty or a hundred and forty times a second buys nothing visible, and it
is not free: the canvas sits under a page of `backdrop-filter` panels, and
every panel re-blurs on any frame where what is beneath it changes. Measured
on the production build, the shipped loop plus two perpetual CSS animations
held the GPU process at **35% busy indefinitely**; with both idle it sits at
**0.2%**. The scene loop and a looping CSS animation are each *independently*
sufficient to hold the compositor at full refresh rate, so fixing one alone
measured no better than 1.1×. Hence two hard rules: `render()` runs on its own
cadence (`RENDER_STEP_MS`, 15fps) rather than the display's, and the loop
parks itself when the document is hidden *or* the window loses focus — a
hidden tab already stops `requestAnimationFrame`, but a merely unfocused
window does not. It always paints one frame before parking, so a page opened
behind another window still has a room in it. In CSS the same rule reads: no
animation loops forever (`globals.css`).

Even at 15fps most frames are wasted: measured on the live build, only ~4
frames a second put down different pixels under normal motion and ~0.1 under
reduced motion — the pet's clips advance about once a second and two clouds
cross the sky at a pixel a second. So `Room.render` replays the frame into
`DigestContext` (`engine/digest.ts`) and hands it to the canvas only when the
hash moves. The test is a *recording* rather than a prediction from scene
state on purpose: there is no second implementation to drift out of step, and
a false skip — the one failure that matters, a scene frozen on screen — would
need the recorder to miss something the drawing does. Everything that can
reach a pixel is folded in at the point of the call, including the effective
transform: the pet is mirrored by `translate(x, 0); scale(-1, 1)` and then
drawn at zero, so its draw call is byte-identical wherever it stands.

This is why `paint()` may not mutate. Whatever the frame changes about the
room — the stroll, a rare moment running out — belongs in `advance()`, which
runs once; `paint()` runs twice and must draw the same thing both times.

**A clip may start after the frame that draws it.** Care arrives over the
stream and is stamped with `performance.now()` in the event handler; the scene
renders with the `requestAnimationFrame` timestamp, which is sampled when the
frame begins — before that handler ran. So an action taken during a frame
lands a few milliseconds in that frame's future, and elapsed time goes
negative. Anything measuring "how long has this been running" clamps at zero.
Unclamped, a frame index reaches -1 and the clip names no frame at all.

**A frame never leaves anything on the context.** The loop deliberately
swallows a throwing frame so one bad frame cannot freeze the scene
(`engine/loop.ts`). That makes a bare `save()` … `restore()` pair a trap: the
throw escapes between the two, and what stays behind is not one frame's
mistake but the context's state for the life of the canvas — its transform,
its clip, its `globalAlpha`, and the depth of its save stack. So **every push
of canvas state goes through `layer(ctx, draw)`** (`engine/layer.ts`), which
pairs the two calls in a `finally`, and `render()` is itself one `layer` — the
frame's own state comes back off the context whether it finishes or dies.

Resetting the transform at the top of `render()` is *not* that guarantee, and
was tried first: `setTransform` moves the matrix and nothing else. It does not
unwind the save stack, and there is no reset for a clip — only a `restore()`
takes one off. A leaked sky clip therefore masks every later frame, including
the architecture blit, which is the scene's **only** full-canvas paint. Once
that blit stops covering the canvas, the surviving pixels of older frames stay
welded into the room: two rugs, two windows, a wall lit from the wrong side.
That is what "the broken backdrop" was. For the same reason the blit has no
path that silently paints nothing — when no offscreen canvas is available to
cache into, the composed pixels go straight onto the target instead.

A fake context in a test is held to the real one's semantics on exactly these
points, because a fake that clears the save stack on `setTransform` or treats
`clip()` as a no-op will certify a fix that does not work.

### 10.2 The Atlas

The original `configuration.ts` contains hand-typed sprite rectangles that do
not match the actual sheet layout — a maintenance trap and a source of visual
bugs. A single hand-laid sheet has the same problem in art form: adding a
sprite means editing one big PNG without disturbing its neighbours.

Instead, every frame is its own file under `art/<category>/<name>.png`, and
`scripts/atlas.ts` **packs** them: frames are shelf-packed in deterministic
`(category, name)` order into the served sheet, and a typed
`atlas.generated.ts` (frame name → rectangle) is emitted alongside a
contact-sheet PNG for visual verification. Adding a sprite is dropping a file
into `art/` and re-running `npm run atlas`. The generated module is committed
(so the build needs no image processing), and a duplicate frame name across
categories is a build error.

A frame can carry an occluder beside it, `<name>.mask.png` (or
`.mask@1x.png`), opaque wherever a prop stands in front of what the head wears
(§21.9). The occluders are packed onto the same sheet, after every frame, so
adding one never moves a frame. They are indexed by frame in `SPRITE_MASKS`. A
mask with no frame beside it, or one that is not its frame's size, is a build
error: it is read in its frame's own pixels.

A frame with a mouth carries a second occluder that is never a file: the packer
finds the mouth in the frame's own pixels (`scripts/head-parts.ts`, the
detection `scripts/head-anchors.ts` anchors the beard on) and packs it after
the prop masks, indexed by frame in `SPRITE_MOUTHS`. A frame whose ears, eyes
or mouth are hidden has none.

The served sheet is **content-hashed**: the packer writes
`public/sprites.<hash>.png`, prunes stale sheets, and emits
`SPRITE_SHEET_URL` in `atlas.generated.ts` — the only way client code may
reference the sheet. Frame rectangles and the pixels they index therefore
ship inside the same bundle and can never go stale against each other; a
repack that shifts coordinates changes the URL too. `next.config.ts` serves
the hashed name with `public, max-age=31536000, immutable`. (This contract
exists because its absence bit in production: a repacked unhashed
`/sprites.png` sat in browser caches for four hours while the new bundle's
coordinates read garbage out of it.)

A corollary that is easy to violate: **retries do not mint cache keys.**
`Atlas.load` retries a failed sheet fetch with backoff, and every attempt
requests the *same* URL. A cache-busting query would pin a separate
year-long browser and edge entry per attempt, to sidestep a poisoned cache
entry that content-hashing already makes impossible — under `immutable`,
the only way a hashed URL's bytes can be wrong is a transfer that failed
outright, and a plain re-request is the direct expression of that.

Two source formats coexist, told apart by filename. `name.png` is native
resolution, packed as-is — the original sheet's frames, extracted losslessly.
`name@1x.png` is on the logical pixel grid (one image pixel per art pixel)
and is upscaled ×5.5 at pack time with cell boundaries at `round(i × 5.5)`,
reproducing the hand-drawn sheet's alternating 5/6-device-pixel cadence. New
art is authored `@1x`: the files are tiny, git-diffable, and editable in any
image editor.

### 10.3 Pixel Fidelity

`imageSmoothingEnabled = false`, integer scale factors only (the canvas picks
the largest integer scale that fits the viewport), and all draw positions
snapped to whole device pixels. Backing store sized to
`devicePixelRatio` so the art is crisp on phones.

### 10.4 Motion and Accessibility

`prefers-reduced-motion` disables particles, reduces the animation to a static
pose per state, and removes toast motion. The canvas carries
`aria-hidden="true"` — it is decorative, and every piece of information it
conveys is also present as semantic HTML (§11.3).

### 10.5 The Head Anchor

Hats are drawn in code over the sprite, and the sprite's head is not in the
same place from one frame to the next: the side view's ear dip sits fourteen
pixels left of the front view's, a bored pet tilts its head, a cheering one
throws its arms past its ears. One fixed position put the crown on an ear as
often as between them, with the far ear's outline poking out beside it.

`scene/head.ts` holds a **head anchor per pet frame**: the column midway
between the two pink inner ears, and the row of the head outline at the
bottom of the dip between them — in the room's head space, columns from the
frame's bottom-centre as the atlas snaps it and rows from its bottom edge.
Frames with no ears (the egg, the gravestone, the medicine) carry `null` and
wear nothing.

Each entry carries more things read off the same art:

- **`brows`** — where an elder's brow tufts (§21.9) stand, bottom-centre:
  midway between the eyes and one art pixel above them, and never so high
  that the tufts' fur rises past the head outline. The eyes are the topmost
  level pair of black shapes enclosed by fur — not the outline, which touches
  the outside, and not the inner-ear contours, which touch pink. The tufts
  once hung nine rows below the hat anchor instead; the dip is the top of the
  skull, so their fur stood above the outline between the ears and read as a
  second, paler pair of ears on every elder.
- **`cane`** — where a Sage's paw grips its cane (§21.9), bottom-centre like
  the beard: `{ x, y }`, plus `behind: true` on a pose that holds it behind the
  body. `null` on every frame that eats, drinks tea, games, sleeps, bathes or
  meditates, and on `dead1`.
- **`nightcap`** — the sleeping art wears its own hat. Where the skyline at
  the anchor column is a vivid colour the pet never is, no cosmetic is drawn:
  a crown over the nightcap was a blue-and-gold smear on the head all night.
  The tufts still show beneath it.

`npm run head-anchors` derives candidate entries from the art (the ears are
pink in every frame) and draws a contact sheet with the crown and the tufts
on every frame for review; the table is committed, hand-corrected where the
art hides an ear or an eye, and render tests hold every clip frame to having
an entry, every entry's tufts to sitting inside the head, and the nightcap
frames to wearing nothing on top.

The room draws the head layer inside the same transform as the sprite — so a
hat mirrors with a pet strolling right, scales with a hatchling, and lands at
this frame's own anchor — and cosmetics are shaped around the anchor: x = 0
between the ears, y = 0 the top of the outline, a hat's base row at y = −1.
The crown's band is 27 pixels, the width of the front view's dip, so it
fills that dip edge to edge. A frame with no anchor gets no tufts either —
the gravestone wears nothing.

---

## 11. User Interface

### 11.1 Routes

| Route | Contents |
| --- | --- |
| `/` | The pet. The whole game. |
| `/memorial` | The wall of past generations. |
| `/leaderboard` | Full rankings. |
| `/about` | What this is, how it works, how to help. |

### 11.2 The Main Screen

```
┌───────────────────────────────────────────────┐
│  Makoto · 4d 6h · JUVENILE  🪙 330  👥 7 watch│
├───────────────────────────────────────────────┤
│                                               │
│              [ the room, canvas ]             │
│                                               │
│              +18.8% 🍖 fed by Emilio  ↑fading │
├───────────────────────────────────────────────┤
│  🍖 Hunger  ████████░░  82%                   │
│  ⚡ Energy  ██████████  97%                   │
│  ✨ Hygiene ████░░░░░░  41%                   │
│  💛 Joy     ███████░░░  68%                   │
│  ❤️ Health  ██████████ 100%                   │
│  👥 7 named caretakers · needs 2.5× the care  │
│  🎟️ Your week · 🍖 60% ⚡100% ✨ 25% 💛 0%     │
├───────────────────────────────────────────────┤
│  [Feed] [Play] [Clean] [Medicate] [Pet]  😊💛 │
│   45s      ✓      ✓      n/a       ✓          │
└───────────────────────────────────────────────┘
```

- **The critical line is drawn on each need bar.** A 1px tick at
  `CRITICAL_THRESHOLD` (20%, read from `tuning.ts` through the shared
  `CRITICAL_PERCENT` in `app/copy/health.ts`, never hardcoded), painted
  over the fill in `foreground` at about 35% so it shows on the dark track
  and on a bright bar alike. It is a landmark and not a label: `aria-hidden`,
  no text, and only the four needs carry it: the health bar is flagged low
  under 20% like the others, but the tick marks where a *need* turns
  critical, and health has no such line to point at. Players could see a need
  fall but not where "low" began.
- Action buttons show live cooldowns and disable with a *reason* on hover and
  in an accessible label: "Makoto is still eating (23s)", "Makoto is asleep",
  "Makoto isn't sick".
- A tile also carries a reason when the action is *allowed* but would restore
  nothing — a spent allowance or a full need (§2.5) — and stays pressable,
  because the action is legal and the game's rules have not changed. Only the
  player's expectation of it has, which is the entire point: they now know
  before the press instead of after it.
- **Feed is a split tile.** Its face serves the free meal in one tap, as it
  always has; the chevron beside it opens a menu — the free meal first, then
  **every food and drink the shop sells**, in shop order, with its perk line.
  What the caretaker owns shows a count and feeds in one tap; what they do
  not shows its price and is bought and fed in one tap, or is locked with how
  far short the balance is (§11.3). Each entry is also judged by
  `canPerform()` with its own item id, exactly as the shop's Pack tab judges
  it, so a drink is offered during a nap when the meal is not; the chevron
  itself is never locked, for that reason. A purchase that goes through but a
  meal the pet refuses leaves the item in the pack, and the notice says so.
  The menu is a `role="menu"`: arrows walk it, Escape closes it, and focus
  returns to the chevron. Two earlier shapes failed: using a meal from the
  pack meant opening the shop and finding the Pack tab — a menu nobody thought
  of as one, because it was nowhere near the tile that feeds — and a menu that
  listed only the pack showed a new caretaker two rows, rice and a link, which
  is not a menu either.
- Under the meters sit two lines of the same small print: the community the
  difficulty is set for (§23.3), and this caretaker's own remaining allowance
  (§2.5). Demand and supply, in that order, in one panel.
- **A sleeping pet says how long it has left**, as a duration and never as a
  clock time: *"Makoto is asleep for the night. Wakes in 3h 20m."* The pet
  keeps one home timezone (§2.7) and its carers do not, so "wakes at 06:00"
  answers the wrong question for most of the room. Without it, players
  refreshed a sleeping pet and concluded the game was broken — *"ok is Makoto
  bugged? He STILL doesn't want anything from me"* — when the honest answer
  was a number nobody was being shown. The night counts down off the schedule;
  a nap counts down off `ENERGY_SLEEP_RECOVERY`, exactly, because a fixed
  amount per sleeping tick is the only thing that moves energy while asleep.
- An action carries two cooldowns at once (§2.5) — the pet's and the
  caretaker's — but it gets **one** bar, spanning the single window from the
  tick that armed it to the tick it frees up. That window is whichever of the
  two ends *last*; reporting the shorter one drains the bar to empty and then
  refills it when the longer one takes over. `cooldownWindow()` in
  `validate.ts` is the one place that decides it, and `canPerform()` gates on
  the same value, so the bar reaches empty on exactly the tick the button
  starts accepting clicks.
- The top bar carries a live 🪙 balance beside the watching count (§13.1), so
  what caring earns you is visible while you are earning it rather than only
  once you open the shop. It updates from the stream, never from a poll, and
  it is labelled as a balance — a bare number read out on its own says
  nothing.
- Meters animate continuously via client-side projection, not in server-push
  jumps.
- The action feed is both a visual toast in the canvas and an entry in an
  `aria-live="polite"` log.

### 11.3 Accessibility

The canvas is decorative. Everything it shows exists in the DOM:

- Meters as `role="meter"` with `aria-valuenow` / `aria-valuetext`.
- The pet's current state as text (`Makoto is asleep`, `Makoto is sick`).
- The action feed as an `aria-live` region.
- All controls keyboard-operable with visible focus rings.
- Colour is never the only carrier of meaning — critical needs get an icon and
  text, not just red.
- **A control that cannot be used says so, and stops inviting the click.** One
  rule, everywhere: it stays in the tab order via `aria-disabled` (never the
  native `disabled` attribute, which removes it), carries its reason as
  *visible text* as well as in the accessible name — a `title` tooltip is not
  a carrier, since it does not exist on touch — and loses its press affordance
  entirely rather than merely dimming. Where the control is too narrow for a
  sentence, the visible text is the **short** form of the reason and the
  accessible name keeps the full one: a care tile is a sixth of a phone's
  width, and "Makoto is asleep" truncated there to `Makoto is asl…`, so every
  tile opened with the same three words and cut off before the one word that
  differed. Abbreviating is allowed; truncating is not. The last part is
  enforced in
  `globals.css` on `.press[aria-disabled="true"]`, not per component: a
  hover-brightened, sweep-animated button reads as live no matter how faint it
  is drawn.

### 11.4 Mobile

This will mostly be opened on phones. The layout is designed mobile-first:
single column, canvas sized to the viewport at an integer scale, action
buttons in a thumb-reachable row, no hover-only affordances.

### 11.5 Audio

Short chiptune SFX per action, an ambient room loop, and a distinct alert
sound for `CRITICAL` and `DIED`. Muted by default with a persistent toggle —
autoplay is hostile and browsers block it anyway. Implemented on the Web Audio
API directly; no audio library.

### 11.6 Styling

Tailwind CSS v4 with a small token layer in `globals.css`. A pixel-art
typeface for headings, a legible system stack for body text. Dark by default,
with a light theme honouring `prefers-color-scheme`.

### 11.7 The Status Line

The one sentence under the canvas ("Makoto is doing fine.") is built from the
whole of the pet's state, not from the ailments list alone — a pet nursed
back from the brink has every need met and a 1% health meter, and "doing
fine" over that meter is a lie. `statusLine()` in
`components/GameView/status.ts` is a pure function of `PetState` and
`DerivedState`, unit-tested line by line, and the first rule that matches
wins:

| Priority | State | Line |
| --- | --- | --- |
| 1 | dead | "Makoto starved. A new egg will appear soon." — the cause worded exactly as the memorial wall words it (`app/copy/death.ts`, one table for both) |
| 2 | egg | "The egg is incubating…" |
| 2½ | meditating (§2.8) | "is in deep meditation. Returns in 1d 18h." — days and hours (`untilReturnText`), falling back to the sleep countdown's hours and minutes in the last day ("Returns in 15m."). It outranks sleep and every need, and carries no health sentence and no elder fragment: nothing is moving. |
| 3 | asleep | by `sleepReason`: "is asleep for the night." / "is napping until the energy comes back." / "was sung to sleep." |
| 4 | any ailment | "is starving, filthy and sad" — worst first, in §2.9's order — with sickness dated last: "just fell sick" (under an hour), "has been sick for 5 hours", "since yesterday", "for 3 days" |
| 5 | health below 25% (§2.3) | "is weak." while health is climbing back; "is dangerously weak." while it is not — an elder, a sick pet, or a critical need. Fading takes over only between 25% and 50%: an elder in that band reads "is fading." |
| 6 | a need under 50% | the lowest one: "is getting hungry." / "is getting sleepy." / "could use a bath." / "is getting bored." |
| 7 | well | by stage: "is small and curious." / "is full of beans." / "is growing fast." / "is doing fine." / "is taking it slow." / "is radiating calm." (a Sage; for its first day as one, "has become a Sage!") |

**The health sentence.** Rules 3 to 7 are followed by a second sentence that
says which way health is moving and why, worded from `derive()`'s
`health: HealthView` (the same `healthTerms()` the projection spends, so the
line never promises a recovery or a decline the simulation is not making).
The reason is the largest drain; ties go need, then sickness, then age.

| `health.reason` | Sentence |
| --- | --- |
| need | "Health is falling: hunger is below 20%." — the worst need, and the percentage is `CRITICAL_THRESHOLD`; just "Health is falling." when the headline already names that need as an ailment ("is starving") |
| sick | "Health is falling: sickness."; just "Health is falling." when the headline already says the pet is sick |
| age | "Health is falling with age." |
| regen | "Health is coming back." |
| holding | alive, this means sickness exactly cancels recovery (a sick pet that is fed). Below full health: "Health is stuck: sickness stops it coming back.", or just "Health is stuck." when the headline already says the pet is sick. At full health there is nothing to be stuck below: "Health is holding steady." |
| full | nothing |

**Danger is not buried.** The headline carries "is dangerously weak." only
when nothing outranks it. A sleeping or sick pet at under a quarter health
gets a headline about the sleep or the sickness, so whenever health is frail
and the headline did not say so the sentence does: "Health is dangerously low
and falling: hunger is below 20%.", "…and falling with age.", "…and stuck:
sickness stops it coming back." A recovering pet is not in danger, so "Health
is coming back." stands alone.

A cause is never said twice. The headline names an ailment only on the
ailment line (rule 4), and a need can be below the critical line without
being an ailment yet (hunger at 17% is short of "starving" at 15%), so the
sentence names the need or the sickness exactly when the headline did not.
A sleeping pet's headline names neither, so the sentence still does.

Dead and egg lines carry none, so a dead pet's steady health is never
reported. One fixed line per state, warm in tone, no rotation: every
caretaker reads the same words, and the tests are exact.

**The elder fragment.** For every living elder, and every Sage against its
flat line, whichever way health is moving, today's hold line and where the needs average now follow the
sentence as a small muted fragment: "needs 72% · at 81%" (line, then
average). The numbers live only there, so "falling with age" is a short
sentence and the fragment says by how much. `HealthView.elder` carries them
in per-mille and the UI formats: whole percents (floored), unless flooring
would make the two equal, when both show one decimal ("needs 62.5% · at
62.4%") so an elder below its line never reads as level with it.
`statusLine()` returns `{ text, elder }` so the page can set the fragment
quieter (smaller, 80% opacity, which keeps the muted text above AA contrast,
tabular figures) without cutting it out of a string. It sits last on the
line, after the venue clause, as a footnote to the sentence. The terse form
is `aria-hidden`; a screen-reader-only sibling reads the whole of it
("Today's line is 72%; needs average 81%."), because a `title` tooltip is
neither reliably exposed nor shown on touch.

The venue clause ("Out at the shrine path today.", §22.8) comes before the
fragment, on its own.

---

## 12. Web Push

The highest-leverage retention mechanic: the pet gets sick at 2pm on a
Tuesday and the people who care get told.

- Standard Web Push with VAPID keys. No third-party service.
- Opt-in only, behind an explicit button — never an on-load permission prompt.
- Service worker at `public/sw.js`, registered lazily after first interaction.
- Subscriptions stored per caretaker; a `410 Gone` from the push service
  prunes the subscription.
- **Triggers:** `BECAME_SICK`, any need crossing `CRITICAL_THRESHOLD`
  downward, `health < 25%`, `FADING` (an elder's or Sage's health below 50%,
  re-arming past 55%, and silent during meditation — §2.10), `DIED`,
  `HATCHED`, `EVOLVED`, and the meditation (§2.8).
- **The meditation and the Sage.** "<name> has entered deep meditation 🧘",
  "Needs and health hold still for two days. <name> rises a sage.", once per
  generation while the meditation is recent. The Sage arrives through the
  ordinary evolved push, deduped as `evolved:SAGE` ("<name> is now sage"); a
  Sage's stage start is the end of the meditation rather than an age in
  `STAGE_STARTS`, so the dispatcher reads it from `sageStartTickOf`.
- **Throttling:** at most one push per caretaker per 30 minutes, and each
  trigger uses hysteresis: after firing, it re-arms only once the underlying
  value has recovered past `CRITICAL_THRESHOLD + 5000` and stayed there for
  30 minutes. A genuine relapse re-notifies; oscillation around the boundary
  cannot. Notification fatigue kills opt-in rates faster than anything else.

---

## 13. Economy and Minigame

In scope for v1, built last (Phase 8) once the core loop is proven.

### 13.1 Coins

Caretakers earn coins for care actions, weighted by how *needed* the action
was — feeding a starving pet pays more than feeding a full one. This is the
same diminishing-returns curve as §2.6, so the incentive points at the pet's
actual need rather than at button-mashing.

Bonuses: daily streak, being present at a hatch or an evolution, and being a
top-3 caretaker at a generation's end. Of the evolution bonus, only the Sage's
ascension (below) is built.

**The Sage pays (§2.8).** While the pet is a `SAGE`, care coins and the want
reward (§25.4) are half as much again, `wisdomCoins(base, stage)` =
`floor(base × 3 / 2)` (`SAGE_COIN_NUMERATOR` / `SAGE_COIN_DENOMINATOR`,
`server/social.ts`): a granted wish pays 15. The one-coin floor and the
nothing-for-nothing rule still apply first; quest rewards and minigame payouts
are unchanged. The write routes pass the pet's stage at the action, and the
parameter is required, so no caller can skip the bonus by omission.

When the meditation ends, every caretaker with at least one `CARE` event in
the fourteen days before it began (`SAGE_ASCENSION_WINDOW_TICKS`) is paid
`SAGE_ASCENSION_COINS` = 300 (`server/ascension.ts`). The leader checks on every
tick it observes a living Sage rather than listening for the milestone, so a
leader that was down at the moment still pays when it returns. It is the
daily quest's pattern (§21.7): claim, then pay. A marker
`{ _id: "ascension:<generationId>" }` in the `ascensions` collection is
inserted first, and a duplicate key pays nobody, so two leaders, a retry or a
restart cannot pay twice; a process lost between the claim and the payout
loses those coins rather than doubling them. A cheap read of the marker keeps
every later tick off the event log, and the event query itself is bounded to
the fourteen-day window.

Coins are **per caretaker**, not communal — the balance lives on the caretaker
document and is spent through a filter that *is* the affordability check. What
is communal is what the coins buy (§13.2): toys for the generation, cosmetics
and decor for the room. A private wallet, a public purchase.

The balance is **live**. It moves the moment anything moves it — a care
action, a minigame payout, a quest, a purchase, a chip-in, a refund — and it
moves wherever the caretaker is looking, because it rides the stream as the
`purse` message (§7.2) rather than being fetched. The pack travels with it, so
what you own is as current as what you can spend. Both are shown in the game's
top bar as well as in the shop, since a number nobody can see is not worth
keeping live.

### 13.2 Shop

| Category | Items |
| --- | --- |
| Food | A meal scales `FEED`'s base magnitude and carries **perks** — flat, signed side effects bounded by purchase price, so they skip the diminishing curve and the caretaker budget but never the clamp. The catalog: Onigiri (×1.20, +1.5% joy), Fish Feast (×1.45, +3.5% joy), Sausage (×1.35, +2% joy), Nile River Pizza (×1.75, +1% joy, −3% hygiene), Candy (×0.40, +4% joy, −1% health). The costs are the point: with every meal strictly better than the free one, feeding was a budget check, and a menu is only a menu when the choice means something. A health cost floors at 1 — a treat is never what kills the pet. Consumed on use. **Appended, never inserted** (§21.4). Peppers are characters in this world, not ingredients, so they never appear here — the Pepper Treat was legacy and is now Onigiri. |
| Drinks | Restore energy, not hunger. The lift is flat and bounded by price, so like a perk it skips the diminishing curve and the caretaker budget; a drink may carry perks of its own — Soda (80 coins, +16% energy, +2% joy, −1% health) does. Drinks are not meals: they live in their own table, outside the taste quirks (§21.4) and the cravings (§25), which index the meal list by position. Every drink's energy exceeds the exhaustion line, for the reason below. Drinks are the only consumables Makoto takes while asleep — during a **daytime** sleep, napped into (§2.9) or sung into, never the night's — and a drink **ends that sleep outright**. The Energy Drink (120 coins, +30% energy) is the one bought for it. Two earlier rules made it a famously dead item, and both are worth recording. It woke Makoto only once the bonus happened to carry energy past the 40% wake line, but a nap begins *below* the 15% exhaustion line and the bonus was exactly the 25-point gap between the two: every nap answered in its first minutes swallowed the can and slept on. And it was refused during a lullaby's sleep, which projection ends at the identical threshold and which a caretaker cannot tell apart from a nap by looking — invisible reasoning, presented as a broken item. The bonus now exceeds the exhaustion line, which is the invariant the unconditional wake rests on: a pet woken by a can is always rested enough to stay awake rather than dropping straight back into the nap it was just lifted out of. Given through `FEED`, so it shares `FEED`'s cooldowns. Consumed. |
| Medicine | Cures `SICK` instantly with no cooldown. Consumed. |
| | **A consumable is reserved before the simulation runs** — that is what stops two requests spending the same last one — and handed back if the action is rejected *or* if it turns out to have done nothing. The test is not `applied === 0`: half of what an item gives bypasses the budget and the curve, so a Fish Feast eaten by a full pet still lands its joy and is genuinely used up. `reduce` reports whether the event moved the pet at all — any need, its health, its sleep, its sickness — and only a care action that moved none of them returns the item. Comparing the pet rather than reasoning item by item means a consumable added later is judged correctly without this rule being revisited. The shop says which happened rather than reporting "Used it" over an untouched pack. **It earns no coins either** — §13.1's one-coin floor rounds a small contribution up, and an action that moved nothing is not a small contribution; paying it made a spent allowance into a slow, dull way to farm the shop. The contribution row is still written, because §23.1 weighs a caretaker's week by the days they turned up, and someone who tried did turn up. |
| Toys | Raise the `PLAY` base magnitude. Permanent for the generation, and **funded communally** rather than bought outright (§21.8). |
| Cosmetics | Hats and accessories for the pet. Permanent, cross-generation. |
| Room decor | Community-funded upgrades to the room, visible to everyone. Permanent. |

Cosmetics and decor are the interesting sink: they are **visible to everybody**,
which turns spending into a form of contribution rather than a private
inventory.

**Presentation.** The shop is a modal overlay over the game screen, not an
inline panel — it is a place you go, and while you are there the game screen
should not be scrolling away underneath you. A bottom sheet on phones, a
centred card from `sm:` up.

```
┌──────────────────────────────────┐
│ 🛒 Shop            🪙 1,240    ✕ │  sticky
│ [Pack] Food  Toys  Style  Room   │  sticky, role="tablist"
├──────────────────────────────────┤
│ 🍖 Fish Feast                    │
│    Feeds ×1.45 · +3.5% joy       │
│                        [ 🪙 150 ]│
│ 💊 Super Medicine       ~🪙 250~ │  ← locked
│    Needs 90 more 🪙              │
├──────────────────────────────────┤
│ Bought Fish Feast!               │  sticky, aria-live
└──────────────────────────────────┘
```

- **Five tabs, one visible at a time**, filed by what an item *does* rather
  than by how it is paid for: **Pack** (consumables you own, used from here),
  **Food** (food, drinks and medicine), **Toys** (this generation), **Style**
  (cosmetics Makoto wears), **Room** (everything everyone sees — decor, wall
  styles §22.5, and places §22.8 with their ballots §22.9). Pack keeps its
slot when empty, carrying an
  empty state, so tab positions never move under the thumb.
- **The balance never scrolls away.** It lives in the sticky header beside the
  title; the result notice lives in a sticky `aria-live` footer. Both are
  visible from any row. Balance and pack come from the stream's `purse`
  (§7.2), not from the shop's own fetch — the shop holds no copy of anything
  the stream already knows, which is why the number moves while you care for
  Makoto with the shop open. What it does still fetch is the catalog and the
  co-op pools, which have no live channel.
- **One row anatomy** for every item in every tab: icon · name over a muted
  detail line · a fixed-width action slot. This is what keeps prices, badges
  and buttons aligned down the whole list.
- **Availability is decided before the click, not after it.** Every action
  resolves to available or unavailable-with-a-reason *before* it renders, and
  an unavailable one follows the §11.3 locked-control rule — the reason
  replaces the row's detail line. Actions on the pet (using pack food or
  medicine) gate on `canPerform()`, the same authority the server enforces
  with (§4.1); purchases gate on the balance. A reason is always player-facing
  copy — never a raw `RejectionReason` enum, which is what
  `Makoto can't right now (ASLEEP)` was.
- Dialog chrome: `role="dialog"`, `aria-modal`, Escape and backdrop close,
  focus enters on open and returns to the shop button on close, and the item
  list — not the page — is what scrolls.

### 13.3 Minigames

`PLAY` launches a short skill game from a ten-game roster, picked at random
per run (a `?game=` query pins the choice — for sharing a favourite and for
deterministic e2e runs). The player's score determines the joy restored and
the coins earned. While a run is live, every other connected client sees the
pet playing and the live score — spectating is the point, and it is the
reason this is a realtime feature rather than a solo one. One run exists at a
time, world-wide, by design.

A game's title is display text, read from its roster entry everywhere it is
shown; its id (`coffeerun`, `sausageparty`, …) is the stable key that event
logs, wishes, quirks and records store, so a title can change without
touching history. Four titles changed for that reason, to say what the game
is: Coffee Run became Sneaky Brew, Wheel Sprint became Wheel Rhythm, and
Sausage Party, where no sausage ever appears, became Tea Party. Don't Get
Sausaged, named for its fail state rather than its game, became Natsumi Says.

| Game | Play | Beats |
| --- | --- | --- |
| Dust Dash | 20s runner: hop the dust bunnies | one point per cleared bunny; collision ends the run |
| Snack Catch | 25s: steer under falling meals, dodge the one thing that is not one | +1 per snack, −3 for the sock |
| Bubble Bath Pop | 25s: pop the bath bubbles before they escape | +1 per pop |
| Simon Squeaks | memory: repeat Makoto's pose sequence on four pads | +1 per completed round; a miss ends the run |
| Wheel Rhythm | 30s rhythm: tap as the spark crosses the wheel's top | +1 per on-beat hit |
| Makoto Shuffle | shell game: keep your eye on Makoto under three shuffling bowls | +1 per correct bowl; a wrong pick ends the run |
| Natsumi's Watch | 30s sneak: scurry for the treat only while Natsumi looks away | +1 per treat reached; caught moving means back to the start |
| Sneaky Brew | 30s: brew a pot, and hide the machine before Natsumi reaches it | +1 per cup poured; a smashed machine costs the pot in progress |
| Tea Party | 35s: serve each guest the plate they are holding up | +1 per plate matched; a wrong plate costs that guest's patience |
| Natsumi Says | reaction: do what Natsumi says, before she finishes saying it | +1 per command obeyed; one miss and Makoto is a sausage |

A game may also restore a second need beside joy — a `bonus` on its roster
entry, set only on Bubble Bath Pop (hygiene, `BATH_HYGIENE_BASE` = 10%). The
base is scaled by the run's performance (so 5%–15%), then takes the ordinary
road: the diminishing-returns curve on the current need, the caretaker's
remaining allowance for it, and `recordApplied`. The curve halves the bonus at
50% hygiene, so a par run on a half-clean Makoto gives about 5%. It spends the
same hygiene allowance CLEAN does and can never exceed what care could do
anyway. Toys and wishes scale joy only. It is not a `CLEAN`: no cooldown is
set or checked, no want is fulfilled, and no coins or ledger credit follow.
Because `itemId` names the game on every past run, it cannot switch the effect
on without washing historical logs; the `CARE` event carries an optional
`minigame` field instead, written by the play route from the server-side
session. `reduce` applies the bonus only when that field is present, so logs
from before it fold exactly as they always did, and reports what it applied
(`ReduceResult.bonus`) for the route to return and the result line to show.

### 13.3.1 The three-second pre-roll

Every run opens with a **three-second countdown** (`MINIGAME_COUNTDOWN_MS` in
`src/sim/minigames.ts`). The game component mounts and paints its opening
frame immediately — the real board, with its real props in their starting
positions — but its clock is held at zero and its inputs are ignored until the
count expires, so a player who has just been handed a random game gets to read
it before it moves. The numerals are the Shell's, drawn over the canvas; the
freeze belongs to the shared game loop, so no game implements its own.

The constant lives in the shared roster module because both ends need it: the
client paints the countdown, and the server's game session has to outlive it,
since the run's first score heartbeat only comes once play begins.

### 13.3.2 Natsumi

**Natsumi is Makoto's owner, and she torments the pet.** Natsumi's Watch is her
debut, and she is the sheet's first character besides the pet. Her frames are
authored as letter grids in `scripts/art/natsumi.mjs` — one head per state
stamped onto a shared body — and `npm run art:natsumi` writes them into
`art/natsumi/` for the same `npm run atlas` run that packs everything else.

She is a witch: lavender hair that runs through pink to blonde at the very
tips, a spiky fringe over two side locks, yellow skin, and eyes that are two
pixels curving upward so she reads as pleased with herself. Her dress opens in
a V that shows the cream underneath, with a ribbon tied at the point of it and
shoes dyed to match; from behind there is no V and no ribbon, because a bow at
her throat cannot be seen from the back.

Four states, each drawn twice — bare-headed, and under the witch hat:

| Frame | She is | Makoto may |
| --- | --- | --- |
| `natsumiAway` | turned around: all hair, plain dress | run |
| `natsumiTurn` | mid-swing, one eye clear of the hair | run, briefly |
| `natsumiWatch` | facing Makoto | not move |
| `natsumiGrin` | eyes bulging, teeth bared, having caught Makoto | nothing — Makoto is back at the start |

`natsumiHatAway`, `natsumiHatTurn`, `natsumiHatWatch` and `natsumiHatGrin` are
the same four under the hat, which the generator stamps over the top rows of
her crown; the hatted frames are correspondingly taller, and a game that wants
them only has to name them.

The frames carry the whole rule, so their readability is load-bearing rather
than decorative: a player who cannot tell `natsumiAway` from `natsumiWatch` at
a glance cannot play at all. Two details exist purely to serve that — the
`turn` frame's face is half-covered rather than merely different, and the
grin's eyes are white with an iris so the state reads even at a glance.

Three more things are true about her, and each one is a game below. **When a
Makoto displeases her, she turns it into a sausage.** **She destroys the drip
coffee machine every single time they try to make coffee.** And **Makotos hold
sausage parties** — tea parties, but with sausages, which are the Makotos who
misbehaved, a fact the guests are entirely oblivious to. The games play the
joke straight and never explain it; the sausage on the plate in Natsumi's
Watch is the same sausage the party is eating.

### 13.3.3 How the newer games play

**Makoto Shuffle.** Three bowls sit overturned on the floor. Makoto ducks
under one in plain sight, the bowls drop, and then they swap in pairs — more
swaps and faster ones every round — until the player picks the bowl Makoto is
under. A correct pick is a point and the next round starts harder; a wrong
pick ends the run, so the tension is cumulative rather than per-round. There
is no last round: the run goes on until the first wrong pick. It is the
only game in the roster that asks the player to *track* rather than react,
remember a sequence, or keep a beat.

**Natsumi's Watch.** A treat sits at the far end of the desk and Natsumi looms
over it. Hold the pointer (or space) and Makoto scurries; release and Makoto
freezes. While her back is turned the pet can run freely; a moment before she
turns she telegraphs it, and if she catches Makoto moving she flicks the pet
back to the start, dizzy for a beat. Reaching the treat is a point, after
which she resets Makoto herself and dangles the next one. Thirty seconds, no score
penalty for being caught — the punishment is the lost ground, which is
punishment enough. It is the roster's only hold-and-release game.

**Sneaky Brew.** The pot fills while the player holds, up to five cups, and
letting go pours it — banking those cups as points. Natsumi walks in from the
right on her own schedule, and a pot still brewing when she arrives is a
machine on the floor and a pot worth nothing. One button, and the only
question it ever asks is when to stop: the roster's only press-your-luck game.
Natsumi only smashes a pot that is brewing the instant she arrives, and her
walk-in is in plain view, so perfect play brews nearly the whole run and is
bounded only by the fill rate (`SNEAKY_BREW` in `src/sim/minigames.ts`: one
cup per 700ms, so 42 cups in a run). The rules live in the pure module
`sneakyBrewRules.ts`, where a test plays a perfect run across many seeds and
frame rates and checks that it is never caught and beats one pot per round
trip.

**Tea Party.** Guests around the table hold up what they want; serve the
guest who wants the dish currently on the tray. A right guest is a point, a
wrong one costs that guest's patience, and an empty patience bar ends their
visit unserved. The tray takes a beat to plate the next dish, and that reload
is what paces the game — without it the only limit on scoring would be how
fast a player can tap, which is not a skill this roster tests. Pure
order-matching, and the only game that asks the player to read several things
at once rather than time one thing.

Two rules keep it a matching game rather than a waiting game, and both
exist because the first version was, in practice, neither.
**The kitchen never sends out a dish nobody at the table asked for**: every
deal is drawn from what the seated and arriving guests are holding up, and a
dish orphaned by a walkout is taken back and re-plated. The first version
dealt the opening tray at random and a fifth of later trays too, with no way
to discard one — two runs in five opened on a dish with no taker, and the
only exits were a wrong tap or a seven-second wait. **Every outcome
is visible**: a wrong plate lights the chunk of patience it cost, a guest out
of patience storms off angry with a ✗ where their order was and a `lost`
counter that climbs, and a tap while the kitchen is still plating wobbles the
plate rather than vanishing. The tray is the biggest prop on the board and
sits centre-front under a `SERVE` label; the guests' orders are small speech
bubbles. Four look-alike dish icons with the authoritative one in a corner
read as pure chance, and a game whose failures are silent is
indistinguishable from one that is random. The rules are a pure module
(`teaPartyRules.ts`) with the randomness injected, and the no-dead-dish
rule is a property test over thousands of random steps.

**Natsumi Says.** Natsumi gives a command — sit, spin, sleep, cheer —
and Makoto has a shrinking window to obey it on the four pads. Obeying is a
point and the window tightens; one wrong move or one hesitation and she turns
Makoto into a sausage on a plate, which ends the run. It is Simon Squeaks' pads
with the memory replaced by pure reaction, and the roster's best fail state.
The pads never show the answer: the shouted word is the only cue, drawn large
and in no pad's colour, and a pad lights only once it has been pressed. The
first version lit the ordered pad as the order came, which turned a reaction
game into "tap the bright one" and made the shouting decoration.

**Bubble Bath Pop.** Bubbles foam up from the tub; tap one to pop it for a
point, or press Space for whichever is closest to escaping off the top. The
first version crowded every bubble into the left 60% of the board and drifted
them all the same way, so half the tub sat empty and the other half was a
scramble of small, fast targets — about 24 CSS px at phone width, half a
touch target. Now **a bubble spawns anywhere across the tub and drifts either
way, on a path chosen to keep the whole sprite on the board for its entire
rise**, so the foam covers the board evenly and nothing is ever half off the
edge. **A tap pops the bubble nearest to it**, and no bubble is a tap target
smaller than about 42 CSS px across: reaches overlap at that size, and the
topmost bubble that happened to contain the tap is not the one the player was
aiming at. How many bubbles appear, and how fast, is unchanged — the fix
makes bubbles reachable, not more numerous. The rules are a pure module (`bubblePopRules.ts`) with the
randomness injected, and the stays-on-the-board rule is a property test.

**Scores are uncapped, and the client is trusted.** Each game is scored
client-side and the server takes the score as given: no maximum score, no
score-per-second ceiling, no minimum input count, no minimum run length. This
is a deliberate trade for a friends' toy. The server once validated each run
against a hand-estimated per-game plausibility envelope, and those estimates
were never checked against the games' rules. The best honest runs landed
above them, came back `422 implausible`, paid nothing, and never reached the
records (§21.3), and nobody could see it happening. Player experience wins
over anti-cheat: a forged request can claim any score, coins and record, and
that is accepted. The chosen game is still fixed at `start` and stored in the
server's session, so the event, the payout curve and the records always name
the game that was actually opened. Per-game curves translate the score into
the `PLAY` performance multiplier, clamped to 50–150 because it bounds
Makoto's joy rather than the score, and a coin payout that has no ceiling.

**The round-based games are endless.** Simon Squeaks, Makoto Shuffle and
Natsumi Says have no last round and no run-wide time limit: each runs until
the player's first mistake, and each already grows harder every round (a
longer sequence, more and faster swaps, a window that tightens to 700ms).
Natsumi Says ends on hesitation by its own rules. Simon Squeaks and Makoto
Shuffle would otherwise wait for a press forever, so on the player's turn
fifteen seconds with no press ends the run and keeps the score. The timer
restarts on every press, so a long sequence is never cut off while the player
is still pressing. The timed games keep their 20–35s runs, which are their
design.

**The game session has a sliding lease, not a fixed lifetime.** Runs have no
fixed length, so the room's single session key cannot be sized to one.
`start` claims it for the pre-roll plus a 60s idle window, and every 2s score
heartbeat from its owner renews it to 60s. A run that stops reporting, such
as a closed tab or a crash, frees the room a minute later, and the window is
long enough to ride out a backgrounded tab's throttled timers. `finish`
deletes the key.

---

## 14. Repository Layout

```
Makotogotchi/
├── SPEC.md                     # this document — source of truth
├── README.md
├── Dockerfile
├── .dockerignore
├── next.config.ts              # output: "standalone"
├── tsconfig.json               # strict, "@/*" → "src/*"
├── eslint.config.mjs           # flat config + layer-boundary rules
├── vitest.config.ts
├── playwright.config.ts
├── postcss.config.mjs
├── package.json
├── instrumentation.ts          # boots the engine + tick loop at server start
├── .github/workflows/
│   ├── ci.yml                  # typecheck · lint · unit · build · e2e
│   └── docker-publish.yml      # ghcr.io/reclyptor/makotogotchi
├── art/                        # one PNG per frame (SPEC §10.2)
│   ├── pet/                    # pet poses and expressions
│   ├── food/                   # meal and snack items
│   ├── games/                  # minigame props
│   └── natsumi/                # Makoto's owner, four frames (SPEC §13.3.2)
├── scripts/
│   ├── atlas.ts                # packs art/ into the sheet + typed atlas
│   ├── art/                    # letter-grid sources for the drawn frames:
│   │                           # natsumi.mjs, props.mjs → art/, then re-pack
│   └── cloudflare-setup.sh     # idempotent edge config (SPEC §19.3)
├── e2e/                        # Playwright suite + dockerized-store stack
├── public/
│   ├── sprites.<hash>.png      # packed atlas, content-hashed, generated
│   └── sw.js                   # push service worker
└── src/
    ├── sim/                    # PURE simulation core (SPEC §4) + economy.ts
    │                           # secret.ts — spectacle mood (SPEC §26.3)
    ├── server/
    │   ├── db/                 # mongo client, collections, repository
    │   ├── redis/              # client, write lock, leader lease
    │   ├── engine/             # engine (serialized write path), lifecycle, messages
    │   ├── push/               # subscriptions store, dispatcher, sender
    │   ├── stream/             # hub (one Redis sub per pod) + snapshots
    │   │                       # (one reconciliation cycle per pod, §7.4)
    │   ├── env.ts identity.ts ratelimit.ts presence.ts http.ts
    │   ├── social.ts votes.ts shop.ts snapshot.ts schedule.ts
    │   └── runtime.ts once.ts testsetup.ts
    ├── game/                   # canvas engine, anim machine, room scene, audio
    │                           # scene/party (SPEC §26.4)
    │                           # scene/backdrop/outdoors/ — one file per venue
    │                           # over a shared sky/buffer module (SPEC §22.8)
    └── app/                    # Next.js App Router
        ├── layout.tsx page.tsx globals.css
        ├── memorial/ leaderboard/ about/
        ├── health/ ready/
        ├── api/                # care state stream react nickname leaderboard
        │                       # memorial name-vote push shop play konami
        ├── hooks/              # usePetStream (client reconciliation, SPEC §7.4)
        │                       # konami (pure matcher) + useKonami (SPEC §26.1)
        └── components/         # GameView PetCanvas Meters FeedLog VotePanel
                                # RetroOverlay (SPEC §26.5)
                                # NicknameEditor PushToggle QuestBanner
                                # WantBanner (+copy) minigames/ (Shell +
                                # registry + ten games, §13.3)
                                # ActionBar/  index + copy + cooldown.test
                                # ShopPanel/  index (dialog shell) + useShop
                                #             + tabs (pure row model) + rows
```

---

## 15. Configuration

Every value is read once at startup through a zod-validated config module that
**fails fast** — a missing or malformed variable crashes the process on boot
rather than producing an undefined at 3am.

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | yes | Includes credentials and `authSource`. |
| `MONGODB_DB` | no (`makotogotchi`) | Database name. |
| `REDIS_URL` | yes | Includes password. |
| `REDIS_DB` | no (`0`) | Logical DB index. |
| `REDIS_PREFIX` | no (`mgc:`) | Key namespace. |
| `CARETAKER_SECRET` | yes | HMAC key for the caretaker cookie. |
| `VAPID_PUBLIC_KEY` | for push | Web Push. |
| `VAPID_PRIVATE_KEY` | for push | Web Push. |
| `VAPID_SUBJECT` | for push | `mailto:` contact. |
| `PET_TIMEZONE` | no (`America/Chicago`) | Day/night boundary. |
| `MAX_STREAMS_PER_IP` | no (`5`) | SSE connections per client IP (§8.3). The e2e harness raises it: every Playwright worker shares 127.0.0.1. |
| `PORT` | no (`3000`) | |
| `NODE_ENV` | yes | |

No secret is ever read directly from `process.env` outside that module, and no
secret is ever exposed to the client. Only `NEXT_PUBLIC_`-prefixed values
reach the browser bundle, and there are none that are sensitive.

---

## 16. Testing Strategy

### 16.1 Unit — `src/sim` (the bulk of the coverage)

No database, no network, no fake timers, no mocks. Pure functions in, exact
values out.

- Every event variant through `reduce`.
- Every action through `validate` in every legal and illegal state.
- Bounds: no need ever leaves `[0, NEED_MAX]`, under any sequence.
- Exhaustiveness: adding an event variant fails to compile until handled.

### 16.2 Property — the invariants that protect the design

```
projection is path-independent:
    project(project(s, a, ctx), b, ctx) === project(s, b, ctx)  ∀ a ≤ b
replay is deterministic:
    fold(reduce, genesis, log in seq order) is identical across processes
needs are bounded:
    ∀ state reachable by any event sequence: 0 ≤ need ≤ NEED_MAX
diminishing returns are monotone:
    higher current value ⇒ smaller applied magnitude
the difficulty dial holds (both paths, on pinned seeds):
    pure neglect — a full PUP untouched from WAKE_HOUR on a sickness-quiet
    seed reaches CRITICAL hunger in 28–32h and starves in 42–52h
    with illness — on a seed that onsets sickness mid-abandonment, death
    accelerates into the 36–44h band, never faster (credited to sickness
    under ruleset 1 and to hunger under ruleset 2; both dials run under
    both rulesets)
a lone caretaker can rescue:
    a greedy-optimal bot (acts the moment cooldowns and budget permit,
    choosing the action with max marginal health benefit) brings a starving
    pet to "all needs ≥ CRITICAL and health rising" in under 30 min
a lone caretaker cannot sustain:
    the same bot, alone, cannot keep the mean of needs ≥ 50% across
    pet-days 2–8 of a generation
old age is held off by care (ten caretakers, sickness cured on sight):
    a net-gain bot — acts the moment cooldowns and budget permit, taking
    the action with the largest restoration net of the pet's own cost, so
    it pets for joy unless playing pays — looking in every minute keeps a
    fresh elder alive, at 50% health or better, for 30 elder-days
    ten people looking in every half hour, four moves each, lose it to old
    age in 8–18 days
    an elder whose needs are held at a 90% mean keeps ≥ 90% health across
    30 elder-days; held at 70% it dies of age in 14–18 days, at 60% in 10–14
    (histories from before the ramp keep the flat rule, pinned in
    project.test.ts: held at 60% an elder keeps ≥ 90% health for 30 days,
    held at 30% it dies of age in 11–14)
a Sage is easier to keep than the elder it was (elder-care.test.ts):
    ten people looking in every half hour, four moves each, keep a fresh
    Sage alive at 50% health or better for 20 Sage-days
    a Sage held at a 70% mean, under the elder's 75% line, keeps ≥ 90%
    health for 20 days; held at 55%, the foot of its band, it dies of age
meditation is a stasis (sage.test.ts):
    needs and health are equal at the meditation's first and last tick,
    sick or well, and no sickness sets in
```

The last three encode §1.2's design goals as executable assertions — with the
caretaker strategy pinned to a defined optimal bot, so the properties are
decidable rather than aspirational. They are the reason the tuning constants
can be changed safely. Measured values on the committed seeds: critical at
30.1h, pure-neglect death at 45.6h, sickness-path death at 41.1h (those are
ruleset 1's attribution; the times are the same under ruleset 2).

### 16.3 Golden Files

A fixed event log with a fixed seed replays to a byte-identical serialised
state, checked against a committed fixture. Any unintended change to game
rules breaks this test loudly.

### 16.4 Integration — `src/server`

Real Mongo and real Redis in docker, never mocks: the tests exercise the same
drivers, the same index behaviour and the same locking semantics as
production. (`mongodb-memory-server` is not used — its downloaded binaries do
not run on NixOS.)

- Snapshot + event-log recovery reproduces exact state after a simulated
  crash.
- Leader lease: two engines, one leader, clean handover on expiry, zero drift
  across the gap.
- Rate limiter behaviour at the boundaries.

**One pair of containers per run, not per file.** Each integration file used
to boot its own Mongo and Redis. Twenty files in parallel meant forty
`docker run`s racing the daemon, and the losers failed in `beforeAll` — a
different file each run, always `Command failed: docker run`, never an
assertion. The failure was self-feeding: a file whose setup threw never
reached its teardown, so it leaked the container it had already started and
made the next run likelier to lose the same race. The suite had become
unrunnable in its default mode, which is how a green run stops meaning
anything.

`vitest.config.ts` now starts one pair in `globalSetup` and stops them once.
Isolation moves to where it is free — the app already reads its database name
and Redis key prefix from the environment, so each file takes a unique
`MONGODB_DB` and `REDIS_PREFIX` and cannot see another's writes. The one
casualty is `flushall`, which is correct only while a file owns the whole
server; `infra.clearRedis()` deletes that file's prefix instead, which is the
more precise statement of what those tests meant. The full suite runs in
about three seconds in parallel, and leaks nothing.

### 16.5 End-to-End — Playwright

- Cold load → pet renders → feed → meter moves.
- Two browser contexts: A feeds, B sees the attributed toast without
  reloading.
- Cooldown UI reflects server state.
- Reconnect after a dropped stream.
- Keyboard-only traversal of every control.

### 16.6 The Bar

CI runs typecheck (strict), lint, unit, integration, and E2E. **A task is not
complete until all of them pass**, and nothing is committed in a broken state.

---

## 17. Build and CI

- **Next.js 16** App Router, **React 19**, **TypeScript strict**,
  **Tailwind CSS v4**, **vitest**, **Playwright**, flat ESLint config.
- `output: "standalone"` for a self-contained Docker server.
- Multi-stage `Dockerfile` on `node:24-alpine` (the project requires Node
  ≥24; SERAUI's *structure* is the convention being mirrored, not its Node
  version): deps → builder → production, non-root user, `HEALTHCHECK`
  against `/health`.
- `ci.yml`: typecheck · lint · unit · integration · E2E, on PR and on push to
  `master`.
- `docker-publish.yml`: builds and pushes `ghcr.io/reclyptor/makotogotchi`
  tagged `latest` and by SHA, `linux/amd64` only (every cluster node is amd64;
  the emulated arm64 build was dropped after it hung on `npm ci`), with
  GitHub Actions layer caching and build-provenance attestation. Mirrors the
  SERAUI workflow, which is the established convention for this cluster.

---

## 18. Deployment

Target: the k3s cluster at `~/Projects/kubernetes`, reconciled by Flux from
`master` (`core → infra → apps`).

### 18.1 New Manifests — `apps/makotogotchi/`

| File | Contents |
| --- | --- |
| `namespace.yaml` | Namespace `makotogotchi`, Pod Security `baseline`. |
| `deployment.yaml` | 1 replica, pinned to `fluxeon` (matching `seraui`), `ghcr-secret` image pull, non-root, `envFrom` the SOPS secret, liveness on `/health`, readiness on `/ready`. |
| `service.yaml` | `ClusterIP` on port 3000. |
| `secrets/` | SOPS-encrypted `makotogotchi-secret.yaml` + the `ghcr-secret` patch, following the `seraui` pattern exactly. |
| `ciliumnetworkpolicy.yaml` | Ingress only from the `cloudflare` namespace on 3000. Egress to `mongodb`:27017, `redis`:6379, DNS, and the Web Push endpoints by FQDN — the push endpoints need `matchPattern` wildcards: `fcm.googleapis.com`, `*.push.services.mozilla.com`, `web.push.apple.com`, `*.notify.windows.com`. |
| `kustomization.yaml` | Ties them together. |

Plus one line added to `apps/kustomization.yaml`, **and amendments to
`infra/mongodb/ciliumnetworkpolicy.yaml` and
`infra/redis/ciliumnetworkpolicy.yaml`**: both whitelist ingress by explicit
`fromEndpoints` (plus `world`/`remote-node` entities, which in-cluster pod
traffic does *not* match — pods carry their own security identity), so
without adding `app: makotogotchi` from namespace `makotogotchi` on
27017/6379 respectively, every connection from the app is silently dropped.

### 18.2 Datastore Provisioning

- **Mongo:** create the `makotogotchi` database and a dedicated user with
  `readWrite` on it only — not a shared root credential.
- **Redis:** shared instance, dedicated logical DB index, all keys prefixed
  `mgc:` (§6.2).

Both credentials land in the SOPS-encrypted secret.

### 18.3 Rollout

Single replica means a brief gap during a rolling deploy. That is acceptable
and, importantly, *harmless*: the simulation is time-derived, so the pet
resumes exactly where it should be. Connected clients reconnect automatically
via `EventSource` backoff.

---

## 19. Cloudflare

Both `makotogotchi.com` and `makotogotchi.reclyptor.com` serve the same app through
the existing `cloudflared` tunnel (`414c90a2-c38a-46b2-9d6b-53670c4dfc3f`).

### 19.1 Prerequisite — API Token

Tunnel routes are currently managed by hand in the Cloudflare dashboard. To
automate this and keep it reproducible, a scoped API token is provisioned into
the existing SOPS/nix secret pipeline exactly like `github-token`:

1. **You** create the token at
   *Cloudflare → My Profile → API Tokens → Create Custom Token* with:
   - `Account → Cloudflare Tunnel → Edit`
   - `Zone → DNS → Edit` on both zones
   - `Zone → Zone Settings → Edit` on both zones
   - `Zone → Cache Rules → Edit` on both zones
   - `Zone → Zone WAF → Edit` on both zones (for the rate-limit rule)
2. **I** add it to `~/Projects/nixos`:
   - `secrets/secrets.yaml` → `bash.cloudflare-api-token` (via `sops`)
   - `modules/home/secrets.nix` → add `"bash/cloudflare-api-token"`
   - `modules/home/bash/00-init.nix` → export `CLOUDFLARE_API_TOKEN`
   - rebuild, verify the export appears in a fresh shell

This is the only step in the whole project that requires your browser.

### 19.2 Configuration to Apply

| Item | Value |
| --- | --- |
| Tunnel public hostnames | `makotogotchi.com`, `www.makotogotchi.com`, `makotogotchi.reclyptor.com` → `http://makotogotchi.makotogotchi.svc.cluster.local:3000` |
| DNS | Proxied `CNAME`s to the tunnel for each hostname |
| Cache rule | **Bypass cache** for `/api/*` — non-negotiable; a cached SSE stream is a broken SSE stream |
| Compression | Disabled on `/api/stream` (`no-transform` is set, and the rule enforces it) |
| Rate limiting | `/api/care` — 10 requests per 10s per IP (the free plan only permits 10s periods; same average rate as the server-side 60/min bucket) |
| Bot Fight Mode | **Off** for these zones (verified via the `bot_management` API — readable and settable with the token, contrary to earlier belief). Every visitor is anonymous by design; a bot challenge on the action endpoint would break the product. |
| Always Use HTTPS | On |
| Browser Integrity Check | Off on `/api/*` |

### 19.3 Automation

Once the token exists, the configuration is applied by a checked-in script
that is idempotent and re-runnable, so the Cloudflare state is reviewable in
git rather than living only in a dashboard.

---

## 20. Build Phases

Each phase ends with a green typecheck, lint, and test run, and a commit.
Nothing broken is ever committed. Phases 0–5 are the shippable core; 6–9
complete v1.

| # | Phase | Deliverable | Done when |
| --- | --- | --- | --- |
| **0** | Foundation | Repo scaffold, Next 16 / React 19 / TS strict / Tailwind 4 / vitest / Playwright / ESLint with layer rules, Dockerfile, both workflows, `/health`, `/ready`, SPEC.md | `typecheck`, `lint`, `test`, and `docker build` all pass |
| **0b** | Cloudflare token | Token minted by you, wired into `~/Projects/nixos` | `CLOUDFLARE_API_TOKEN` present in a fresh shell |
| **1** | Simulation core | All of `src/sim`, fully tested, zero I/O | §16.1–16.3 pass, including the difficulty-dial and caretaker-bot tests |
| **2** | Persistence + engine | Mongo repos, Redis, leader lease, write lock, `seq`, tick loop, snapshots, recovery | §16.4 passes; a killed and restarted engine reproduces exact state; parallel care writes produce a totally ordered, replay-identical log |
| **3** | API surface | Identity, rate limiting, `/api/care`, `/api/stream`, presence | Two `curl` clients see each other's actions live |
| **3b** | Thin-slice deploy | Image from Phase 0's Dockerfile, minimal manifests + infra CNP amendments, one tunnel hostname, SSE soak test through Cloudflare | A `curl` SSE stream through the real edge stays alive ≥ 30 min with heartbeats intact |
| **4** | Render engine | Atlas generation script, canvas engine, animation machine, room scene | The pet visibly lives on screen; animation machine unit-tested |
| **5** | Game UI | Meters, actions with cooldowns, live feed, presence, mobile, a11y, audio | Playwright E2E green; QA pass on a real phone |
| **6** | Social | Leaderboards, streaks, nicknames, memorial wall, naming vote | E2E covers each |
| **7** | Web push | VAPID, service worker, subscriptions, triggers, throttling | A real notification arrives on a real phone |
| **8** | Economy + minigame | Coins, shop, cosmetics, room decor, spectated minigame | E2E covers earn → spend → visible-to-others |
| **9** | Productionize | Full manifests, Mongo/Redis provisioning, SOPS secrets, Cloudflare automation, both domains | Live on both domains, verified end to end |

Phase 0b runs in parallel with Phase 1 since it is gated on you, not on code.

Phase 3b exists because the riskiest external integration — SSE behaviour
through cloudflared and the Cloudflare edge (buffering, idle timeouts, the
cache rule) — must be validated *before* the entire client pacing model is
built on top of it, not at the end when changing course is expensive.

---

## 21. Liveliness and Community Program

Nine features that deepen the two feelings this app exists for: *it is
alive*, and *it is ours*. They are specified together because they share
machinery — deterministic seeding, the seq event log, the SSE fan-out, the
sprite pipeline — but they land in five independent phases (§21.10), each
individually shippable. Nothing here changes the core simulation contract
(§4): every sim-visible addition folds through the event log exactly like
care actions do, and every presentation-only addition is derived
deterministically from data every client already has.

### 21.1 Greeting of the Day (presentation only)

The `greeting` one-shot clip (pekori bow) exists and is never triggered.
On GameView mount, when the pet is awake, born, and alive, and
`localStorage["mgc:last-greet"]` differs from the current date in the pet's
timezone (the server already exposes the timezone via the schedule context),
the client triggers the `greeting` one-shot after the atlas is ready (delay
~1s so it lands on the settled room) and writes today's date back. Reduced
motion suppresses nothing here — the machine already pins one-shots to their
first frame.

No server involvement, no message types. The bow is the pet greeting *this
caretaker*; it is deliberately not broadcast.

### 21.2 Crowd Moments (presentation only)

Presence messages already carry `count`. When a client observes `count`
rise to ≥ 3 from below (rising edge, not level), the room celebrates: the
`celebrating` one-shot plus heart particles, and a toast "a crowd gathers!".
Throttle: at most once per 10 minutes per client (module-scope ref;
localStorage unnecessary). Reduced motion skips particles as usual.

### 21.3 Per-Game Records (server + UI)

A new Mongo collection `records` stores the best finish per game
and scope: `{ gameId, scope: "alltime" | "weekly", weekKey, score,
caretakerId, at }` with a unique index on `(gameId, scope, weekKey)` —
`weekKey` is `""` for all-time and the ISO week (`YYYY-Www`, computed in
the pet's timezone) for weekly. On every `/api/play` finish, after
`creditCoins`, the route compares-and-swaps the two records (`findOneAndUpdate`
with a `$lt` guard on score — atomic, no lock needed). A newly set record
publishes a new `record` engine message `{ type: "record", game, scope,
score, caretakerId, caretakerName }`, which clients surface in the feed
("🏅 X set the Dust Dash record — 17!") and celebrate via the existing
minigame-finish path.

`GET /api/records` returns both scopes for all five games with holder
nicknames resolved (same `nicknameMap` pattern the leaderboard uses). UI: a
"Records" section inside the existing leaderboard panel — five rows, each
`game title · weekly best (holder) · all-time best (holder)`, using the
Shop panel's aligned-row layout conventions.

Weekly reset needs no job: a new week produces a new `weekKey`, and the
query for "this week" simply finds nothing yet.

### 21.4 Generational Quirks (sim)

Each generation has a personality derived deterministically from its seed —
never stored, never voted, discovered through play:

```
quirks(generation) = {
  favoriteFood:  rng(seed, 0, "quirk-fav-food")  over foodCatalogOf(generation),
  dislikedFood:  rng(seed, 0, "quirk-bad-food")  over foodCatalogOf(generation) \ favorite,
  favoriteGame:  rng(seed, 0, "quirk-fav-game")  over MINIGAME_IDS,
}
```

implemented in `src/sim/quirks.ts` (pure, unit-tested: same seed → same
quirks; favorite ≠ disliked). `FOOD_ITEM_IDS` are the shop's food item ids,
in declaration order.

**The menu is the one the generation was born with.** The draw indexes the
meal list by position, so a longer list would reshuffle every living
generation's taste the day it shipped — the chef title, the craving pool and
what caretakers had learned by feeding would all move at once, and the spec's
own promise ("a property of the generation, never a moment in its life")
would be broken by a shop update. Each egg therefore records
`Generation.foodCatalogSize`, the list's length when it was laid, and every
draw runs over `foodCatalogOf(generation)`: that prefix of today's list. Meals
are **appended, never inserted**, which is what makes a prefix of today's
list exactly yesterday's. Eggs laid before the record existed carry no size
and read as `LEGACY_FOOD_CATALOG_SIZE` (two: Onigiri and Fish Feast), so old
documents, old snapshots and the golden fixtures fold unchanged. A new meal
is on the menu for the next generation; the current one never learns it has
a favourite it cannot have tasted. The sealed memorial was already safe — it
stores the quirks at death — and this makes the living pet as safe.

Effects, all folded in the sim so every client and the server agree:
- **FEED with the favorite food**: `applied` gains ×1.25 before the
  diminishing-returns curve; clients that see the care message for a
  favorite-food feed play `eating` followed by heart particles (the
  favorite is recomputable client-side from the generation seed, which the
  state stream already carries).
- **FEED with the disliked food**: ×0.75, and the client plays the
  `unhappyEat` frames instead of `eating`.
- **Favorite minigame**: the coin payout for a finish gains +25%
  (rounded); the server computes this in `/api/play` from the same pure
  function.

The item id must therefore reach the reducer: the FEED care event context
gains an optional `itemId` (already plumbed for toy bonuses — follow that
pattern; if FEED currently has no item identity, extend the care POST body
and CareEvent the same way `toyBonus` traveled). Quirk multipliers live in
`src/sim/economy.ts` beside the existing curves.

The memorial records each generation's quirks when it ends ("loved pizza,
hated peppers, was best at Wheel Rhythm") — the memorial write path gains
the three fields, computed at death from the seed.

### 21.5 Shared Rare Events (sim tick + presentation)

Roughly once an hour, something small and delightful happens — for
everyone at the same moment, which is the entire point. In the leader's
tick loop: `rng(seed, tickIndex, "ambient") < 1/360` (ticks are 10s → one
event per hour on average) selects an event from a weighted table filtered
by context:

| Event | Context | Weight |
| --- | --- | --- |
| `shooting-star` | pet asleep (night) | 3 |
| `butterfly` | awake, daytime | 3 |
| `coin-dig` | awake | 2 |
| `mystery-noise` | any | 1 |

The event is a **milestone-class event** appended to the log
(`MILESTONE` kind `AMBIENT` with `detail` = event name) so it replays, then
fans out over the existing milestone message path. No economy effect —
`coin-dig` is Makoto finding *its own* shiny thing (the feed says so); the
moment is the reward, and keeping it material-free keeps the log fold
trivial.

Clients render a ~6s overlay in the room: shooting star = a two-pixel
streak tweened across the night sky (procedural, particles system);
butterfly = a new 2-frame `@1x` sprite fluttering a sine path; coin-dig =
Makoto plays `dustbath` frames with gold sparkle particles and a feed entry
"✨ Makoto dug up something shiny!"; mystery-noise = the room dims 10% for a
beat, pet plays `earTwitch`, "…did you hear that?" in the feed. Reduced
motion: feed entry only.

### 21.6 Spectator Cheering (wiring only)

During a live spectacle, reactions become crowd noise inside the player's
game. The Shell (which owns the dialog) subscribes to `onReact` while phase
is `playing` and floats incoming emoji up over the game canvas — a DOM
overlay (absolutely positioned spans with the existing `rise` animation),
never touching the game components. The existing reaction bar and its rate
limit are unchanged; spectators simply see the pill and use the bar they
already have. Cap the overlay at 6 concurrent floaters; excess drops
silently.

### 21.7 Daily Communal Quest (server + sim-adjacent)

One shared goal per pet-day, derived deterministically:
`quest(seed, dayIndex)` — `dayIndex` = days since genesis in the pet's
timezone — picks from a table in `src/sim/quests.ts` (pure, tested):

| Quest | Bar at the baseline community | Grows by | Measured by |
| --- | --- | --- | --- |
| Full bellies | every meter ≥ 70% at the evening check (1h before sleep) | nothing — a meter percentage has nothing to multiply | projection at the check tick |
| Game night | combined minigame score ≥ 40 today | §23's care multiplier | sum of finishes |
| Many hands | ≥ `hands(P)` distinct caretakers perform care today | it *is* the hand count | distinct caretakerIds in today's care events |
| Feast day | ≥ 10 FEEDs today | §23's care multiplier | count of FEED events |

**The bar answers the size of the room, twice.** A flat target is a target a
crowd outgrows: at nine caretakers §23 makes the pet three times hungrier
while ten meals stays ten meals, and one person on a three-minute FEED
cooldown clears it in half an hour. So:

- **Counts scale with appetite.** A count quest's target is
  `round(base × careMultiplier(P) )` — the same per-mille integer arithmetic
  `decayRates` uses, for the reason §23.2 gives. Ten meals at two caretakers
  is thirty at nine. Full bellies is exempt: 70% of a meter cannot be
  multiplied, and the 3× decay underneath it is already the scaling.
- **Every goal wants hands.** Completion additionally requires
  `hands(P) = clamp(ceil(P / 2), 2, 5)` distinct caretakers to have performed
  care today — half the week's active community, floored so a quiet room still
  has a goal it can reach and capped where §23 caps the multiplier. Because
  completion is a conjunction and not a sum, **no amount of solo effort
  finishes a communal day**: a lone caretaker can serve fifty meals and the
  goal stays open. Nothing is discarded or capped — the room simply has to turn
  up. Many hands is the degenerate case where the bar and the requirement are
  the same number.

`P` is the population **frozen at pet-midnight**: the `count` of the newest
`POPULATION` event before the day's first tick (a point read on a partial
index over that rare event type), not the live figure. `PetState.population`
is set by nothing but those events (§23.2), so this is exact rather than an
approximation, and it means an afternoon newcomer raises *tomorrow's* goal
instead of moving a bar the room is already halfway up. A generation older
than its first `POPULATION` event reads as the baseline, so quiet rooms keep
the numbers that shipped before this rule.

A deliberate consequence: a day's goal can now be missed because too few
people showed up. That is what makes it communal, and it costs nothing but the
day's 15 coins.

Progress is **computed, not stored**: `GET /api/quest` derives progress by
scanning today's slice of the event log (bounded — one pet-day of events)
plus, for Full bellies, a projection. The leader's tick loop performs the
completion check (on every tick for count-quests once the threshold could
be met; at the check tick for Full bellies) and, on completion, appends a
`MILESTONE` kind `QUEST_DONE`, credits every caretaker who contributed
today +15 coins (`creditCoins` over the day's distinct contributors), and
the milestone message triggers feed + `celebrating` on every client.
Completion must be idempotent: the `QUEST_DONE` milestone for a given
`dayIndex` is appended at most once (guard: scan-back or a `questDone`
marker keyed by day in Mongo — prefer the marker, unique index on dayIndex).

UI: a slim glass banner between the meters and the action bar — quest text
and two fractions, the count and the hands ("Game night — 120 points today ·
60/120 · 3/5 🙋"), sourced from `/api/quest` on load and nudged by
relevant SSE messages (recompute lazily; exactness between refreshes is not
required). The quest text names the day's actual target, so it is generated
from the number rather than stored as prose. Many hands shows one fraction:
its two are the same. Completed state: gold check + "done! +15 🪙 to today's
caretakers".

**The link carries the goal.** A bare URL unfurled into a static card that
said the same thing every time, so rallying a room around the day's goal
meant typing the progress beside the link by hand. The embed now says it
itself. `src/server/share.ts` derives one view — name, stage and age,
the five meters, and `questLine()`, the goal as a sentence that says what is
*left* ("7 more meals to Feast day · 3/5 caretakers have helped") — and both
halves of the unfurl draw from it: the home page's `generateMetadata` puts
the line in `og:description`, and `app/opengraph-image.tsx` (the file
convention, request-time) draws the card — name, status, meter bars, the goal
along the bottom, in the app's palette. No emoji, because satori fetches
those over the network at render time; no sprite, because a 16px frame
scaled to a card is a blur. The banner gains a share button that copies
`/?goal=<dayIndex>-<current>` (or hands it to the device's share sheet):
the query is a cache key, since a chat unfurls each distinct URL once, and
the page ignores it. An egg shares as "An egg, waiting for a name"; a
memorial as "<name> has passed — a new egg is coming", each as the card's
whole body since there are no meters to draw; a store that cannot be reached
falls back to the slogan under the link and a name-and-slogan card,
and never 500s the page. The banner keeps its own two-fraction JSX rather than the
sentence — it has a progress bar and screen-reader text the sentence would
flatten — so the sentence lives where only a sentence fits.

### 21.8 Co-op Purchases (server + UI)

Grand decor items too expensive for one caretaker, funded communally. New
shop category `grand` with three items (window seat 500, aquarium 650,
kotatsu 800 — rendered procedurally in `renderDecor` like existing decor,
each with one small ambient touch: aquarium bubbles, kotatsu glow).

**Toys fund the same way**, and always should have. A toy is installed for the
whole generation and raises `PLAY` for everybody who touches the pet, so a
model where one person pays the entire 900 coins for the Running Wheel and
everyone else enjoys it was a co-op purchase already — it simply had no way to
say so, and priced itself past what a single caretaker earns in the process.
They are funded *instead of* being bought outright, never as well: two ways to
own the same toy would be two code paths to keep in step and two actions
competing for one row's fixed-width action slot.

Two consequences follow from a toy lasting one generation where a grand item
is permanent:

- **A toy's pool is scoped to a generation** (`funding` key
  `<generationId>:<toyId>`). A pool keyed by the item alone would read as
  already funded for the next pet — who does not have the toy — and could
  never be funded again. Coins put toward a toy whose generation dies before
  the pool fills are lost with it, which is what non-refundable already meant.
- **Funding a toy installs it through the fold**, not the room document: toys
  are simulation state (`PetState.toys`), so `/api/shop/contribute` appends
  the `addToy` event the way a purchase used to. `contribute()` reports the
  funded item's `group` and the route dispatches on it — a room item lands in
  the room from inside `contribute`, a toy is handed back for the engine.

The offers on an open pool gain one case: **a caretaker holding the whole
remainder is offered it in a single press**, so the row reads `+50` and
`Finish it` rather than `+10` and `+50`. Funding a 900-coin toy single-handed
was otherwise eighteen taps, which is not a payment model. The slot still
never holds more than two buttons.

New collection `funding`: `{ itemId, pooled, contributors: { [caretakerId]:
amount } }`. `POST /api/shop/contribute { itemId, amount }` — amount ∈
{10, 50, all-remaining}; deducts the caretaker's coins and `$inc`s the pool
atomically; over-contribution beyond the price is clamped with the excess
refunded. When `pooled ≥ price`, the item becomes communal decor through
the existing decor-placement path, a `MILESTONE` kind `FUNDED` (detail =
itemId) fans out, the feed lists the top three contributors, and everyone's
room celebrates. A funded item's pool row is retained for the memorial
(generations remember who built the room).

UI: **being funded together is a state a row is in, not a section it lives
in.** A grand item sits in the tab of the thing it affects (§13.2) —
furniture under Room · Decorations, a wall style under Room · Wall Styles, a
venue under Room · Places — and while its pool is open the row carries the
progress bar (`pooled/price`) and two press buttons, +10 and +50. When the
pool needs less than a button offers, the pair collapses to a single **Finish
it** that posts `amount: "all"`, so the last stretch is one tap and no
overshoot. A funded row shows what it became. Contributions are
non-refundable; the tab holding them says so once, in one quiet line under
the rows — once per group would be the third copy of a sentence nobody needs
told three times.

Filing them this way is deliberate. A "Together" section groups items by
their *payment model*, which is the one thing a player does not shop by — it
put a wall colour, a piece of furniture and a day out at the beach in one
undifferentiated list, and made a funded wall style appear twice: once in the
section that funded it and again wherever it is switched on. A funded style
has exactly one row, and that row's action becomes its switcher. A funded
venue has exactly one row too, and that row's action becomes its ballot
(§22.9) — three lives on one id: a pool, then a place in the rotation, then
a place the room can back for tomorrow.

### 21.9 Visible Growth (presentation + art)

Life stages already exist in the sim (`stage` in the derived state); the
pet just never looks different. Presentation-layer only:

- **HATCHLING**: drawn at 80% scale (the room's draw call gains a
  stage-driven scale factor; bottom-center anchor unchanged).
- **JUVENILE**: 90%.
- **ADULT**: 100% (today's look).
- **ELDER**: 100% plus a new `@1x` accessory sprite — gray brow tufts —
  drawn in the head layer at the frame's §10.5 brow point, over the eyes
  (stacking under any worn cosmetic).
- **SAGE** (§2.8): 100%, the elder's brow tufts (they draw for every old
  stage, `isOld`), and a white beard, `art/pet/sageBeard@1x.png`, drawn in the
  same head layer at the frame's `beard` anchor, the chin point that
  `scripts/head-anchors.ts` finds from the mouth below the eyes. A frame with
  no brow anchor (`dead1`, `drpepper1`, `drpepper2`) wears no beard either. The
  beard adds one colour to the pet's palette, `#ffffff`, shaded in the belly's
  `#e0e0e0` and outlined in the art's black: the lightest pet colour before it
  was the belly itself, which a beard would vanish into.
  - **Behind props.** The beard hangs down the chest, where some frames
    hold something in front of it: the table on `eat1-2` and
    `unhappyEat1-2`, the cup, its steam and the paws round it on `tea1-2`,
    the controller and the paws on `game1-3`, and the quilt, sheet and the
    paws on them on `sleep1-2`. Each of those frames carries an occluder,
    `art/pet/<frame>.mask.png` at the frame's own size, opaque where the prop
    is. The packer puts it on the sheet and indexes it in `SPRITE_MASKS`, and
    `Atlas.drawOver` erases the beard by it (`destination-out`) before the
    beard reaches the room. So the prop stays in front and the beard's tip
    still shows past it. Each frame's clipped beard is composed once, into its
    own slot of one offscreen strip, so a paint allocates nothing. The slot's
    source rectangle tells the digest (§10.1) which frame it is, the way a
    sheet rectangle does. A frame with no mask and no mouth draws the beard
    straight from the sheet, and so does a page with no canvas to compose on,
    over the prop rather than not at all. The brows sit above the eyes, clear
    of every prop, and are never clipped.
  - **The mouth over the beard.** The moustache hangs from the mouth's top
    row, so the frame's own mouth is drawn over it. The mouth is found
    automatically on every frame, by the detection that anchors the beard
    (`scripts/head-parts.ts`): the small enclosed black marks — the nose dot
    and the curls of the smile, or whatever the pose pulls them into — that
    start at least one art pixel under the eyes and within four, and sit
    inside the eyes' outer edges (a paw raised to the face reaches those
    edges), plus the pink of a tongue inside their bounding box. Those pixels
    are packed as the frame's mouth mask, `SPRITE_MOUTHS`, and the beard is
    erased by the union of that and the prop mask, so no beard pixel lands on
    a mouth pixel. A frame with no detectable mouth has no mouth mask. Nothing
    is drawn per frame: the masks regenerate from the art, so a redrawn
    pose (the meditation arms) gets its mouth for free. The family wall's Sage
    portraits (§22.10) keep the mouth in front the same way.
- **The Sage's cane**: a knotted, slightly bent wooden walking stick,
  `art/pet/sageCane@1x.png`, in Jingles' style and our own drawing. A Sage
  holds it only when its paws are free — idle, walking, the emotes — and sets
  it aside to eat, take tea, game, sleep, bathe or meditate. Each frame's
  `cane` anchor (§10.5) marks where the paw grips it, or is `null` when the
  paws are busy (and on `dead1`); `renderHead` draws it through the same
  scaled, mirrored transform as the other overlays, at that anchor, with a
  plain `Atlas.draw`: no frame that holds it has a prop in front of it, and
  `drawOver` would erase its knob by the frame's mouth mask. It draws last
  of the head layer but the hat — on a holiday, after the garment — so the
  order is robe, brows, beard, cane, hat. The paw holds it, and the Sage's wide
  hermit beard reaches the grip, so a beard drawn over the cane hid its knob.
  A pose that holds it behind the body marks the anchor `behind`, and the cane
  draws under the pet's sprite instead. It never draws on a frame whose anchor
  is `null`, never on an elder, and not on the family wall, whose portraits
  keep the beard only. Presentation only: no sim change.
  - **Halloween**: the holiday scene's `costume` may carry a `staff` frame
    (§22.11). When it does, `art/pet/wizardStaff@1x.png` — the cane's
    silhouette and grip, topped with a glowing orb — replaces the cane at the
    same anchor, over the robe.
- **Meditating** (an elder, §2.8): the `meditating` animation key plays its
  own two-frame clip, `meditate1`/`meditate2`, a seated pose with the eyes
  closed and a slow breath. Those frames carry the brow and beard anchors like
  any other. The key outranks sleep, so a meditating pet seen at night is still
  meditating.
  - **Aura** (the second day, `derived.deepMeditation`, §2.8): drawn by
    the `AURA` painter in `scene/aura.ts` (`scene/auraTypes.ts`), in two halves. The behind half is drawn before the pet's
    sprite and the front half after the head layer, so the near side of an
    orbit passes over the body and whatever the head wears. Each is
    called inside the pet's own mirror with the meditation frame, the room's
    animation clock, the pet's scale and the reduced-motion flag (a still
    frame, aura visible), and only while the base clip is `meditating`. It is
    plain draws on the shared context, so the digest (§10.1) sees it turn and,
    once still, skips the frame. Nothing is allocated per frame, and nothing is
    drawn off the second day or without a painter.

The stage scale applies everywhere the room draws the pet (idle, wander,
one-shots). Minigames keep drawing the adult frames — the game canvas is a
caricature, and a 36px runner does not need life stages. New sprites go
through the §10.2 pipeline (`art/pet/elderBrows@1x.png`,
`sageBeard@1x.png`, `meditate1@1x.png`, `meditate2@1x.png`). The beard and the
meditation pose are modifications of Jingles' sprites and are credited as
such (CC BY 4.0, §3(a)(1)(B)).

### 21.10 Delivery Phases

Same rules as §20: each phase ends with green typecheck/lint/tests (and
e2e where it touches flows), one commit per seam, nothing broken ever
committed.

| # | Phase | Features | Done when |
| --- | --- | --- | --- |
| **L1** | Free wins | §21.1 greeting, §21.2 crowd moments, §21.3 records | records survive an e2e minigame run; greeting fires once per day in a fresh context |
| **L2** | Personality | §21.4 quirks, §21.5 rare events | quirks unit-tested pure; an AMBIENT milestone replays identically after engine restart |
| **L3** | Spectacle + growth | §21.6 cheering, §21.9 stages | cheer emoji visibly float over a live game in e2e; stage scale asserted in a render test |
| **L4** | Communal quest | §21.7 | quest completes idempotently under a restarted leader; contributors credited exactly once |
| **L5** | Co-op purchases | §21.8 | e2e: two caretakers fund an item, it appears in both rooms, coins deducted correctly |


---

## 22. The Living Room

The room is the second character in this app. Until now it was three flat
rectangles and a rug; this section specifies it as a real place — one that
tells you the hour, the weather, the season, and how Makoto is doing,
before you read a single meter.

Two constraints govern everything here. **It is shared**: every viewer,
anywhere on earth, sees the same room in the same state at the same
instant, so every input is either the pet's own clock or a seeded draw —
never the viewer's local time or private randomness. **It is
presentation**: none of this touches `PetState` or the event log. The
backdrop is derived, exactly like the animation key is (§4.3).

### 22.1 Atmosphere Inputs (pure)

`src/sim/atmosphere.ts` is pure and unit-tested, and derives four values:

| Input | Source | Notes |
| --- | --- | --- |
| **Day progress** | the pet's local wall clock (`PET_TIMEZONE`, already streamed to clients) | continuous `0..1` over the pet-day; drives the sky and the sun's arc |
| **Segment** | day progress | `night · dawn · morning · midday · afternoon · dusk`, each with a transition window into the next |
| **Weather** | `draw32(seed, dayIndex, RNG_PURPOSE.weather)`, season-weighted | one forecast per pet-day: `clear · cloudy · rain · snow` |
| **Season** | the pet's local month | `spring · summer · autumn · winter` |

Weather weights are season-dependent: snow only in winter, rain heaviest
in spring and autumn, clear dominant in summer. A day's forecast is fixed
the moment its `dayIndex` turns over, so two caretakers a continent apart
discuss the same rain.

### 22.2 The Sky

The window is the room's light source and its clock. The sky is drawn as
horizontal bands from a per-segment ramp of three hue-shifted colors
(zenith, middle, horizon), and **transitions dither**: during the window
between two segments, the outgoing and incoming ramps are mixed with an
ordered Bayer threshold whose cutoff follows the transition's progress, so
dawn arrives as a dissolve rather than a cross-fade. This is the one place
in the codebase where dithering is correct — a large-area gradient, low
contrast, adjacent ramp values only (§22.6).

Above the bands sit, in order: stars (night only, positions seeded per
generation, twinkle on a slow phase), the celestial body (sun by day, moon
by night, both riding an arc across the pane whose position is day
progress), clouds (drifting on wall-clock time; count and colour from the
weather), and the weather overlay itself (§22.4).

The sky is expensive to compose and changes slowly, so it renders to an
offscreen canvas keyed by `(segment, transition step, weather, season,
theme)` and is blitted per frame. Only the moving elements — clouds,
twinkle, rain, snow — redraw each frame.

### 22.3 Architecture of the Room

Drawn back to front, all in the theme's palette (§22.5):

1. **Wall** — a two-value hue-shifted ramp with a subtle vertical
   wallpaper stripe, brightest near the window and falling off with
   distance (the window is the light source; the wall is never flat).
2. **Picture rail** and **wainscot panelling** below it, each a 1px
   highlight over a darker body — the horizon line of the room.
3. **Window** — frame, mullions, sill, and the sky behind it (§22.2). It
   sits off-centre on the back wall so the light is directional.
4. **Floorboards** — seams converging slightly toward the back wall for
   depth, board widths varied so the pattern never reads as a grid.
5. **Light pool** — a trapezoid of warmer floor cast from the window,
   its length and intensity following the sun's height; at night the pool
   is cool and faint, or warm if the room owns a lamp.
6. **Rug** — a woven pattern with fringe, not a rectangle, centred under
   the pet's wander band. The band is a range of *centres*, and the pet is
   more than half the room wide, so the band is the rug inset on both sides
   by how far the pet's feet reach from its centre line, and then clamped so
   the silhouette cannot cross the room's edge. Both insets scale with the
   life stage (§21.9): a hatchling roams further than an adult. Setting the
   band to the rug's own span instead puts the pet half off the rug — which
   reads as a rug torn in two — and its silhouette through the wall.
7. Existing communal decor and grand items draw over the architecture as
   they do today. `window_seat` no longer draws its own window: it
   **upgrades** the room's window with a cushioned bench and a wider
   frame.

**The `picture` decor is the one piece that is a picture.** Every other item
is a handful of rectangles in the theme's palette, which is all a plant or a
lamp needs to read; a portrait, whose whole point is that there is something
on the wall worth looking at, needs more than that. It is a real drawing —
Natsumi and her mouse, `scripts/art/portrait-source.png` — put through a
pixel filter down to 48×48 at 20 colours. It keeps the drawing's own palette
rather than the room's: a painting does not repaint when the walls do (§22.5).
Only its frame is furniture, and only the frame is drawn as rects. It hangs
level with the window, which is the only other thing on that wall.

The filter is a script, `npm run art:portrait`, not a one-off: it crops to the
drawing's own bounds, area-averages each cell **weighted toward ink**, and
median-cuts the result to a palette, writing `portrait.generated.ts` and a
contact print to look at. The weighting is the whole trick — the strokes are
one to three pixels wide on a 449×420 sheet surrounded by white paper, so a
plain mean at 48 across dissolves the drawing into off-white. Keeping the
filter in a script rather than its output in a hand-edited file is what makes
the result reviewable: nobody can tell by eye whether 48 rows of palette
letters are right, but they can tell whether the filter is.

The room paints twice a frame (§10.1) — once into the digest, and again onto
the canvas only if that hash moved — so the picture is cached on an offscreen
canvas and blitted, the way the architecture is (§22.2). Drawing it as the
several hundred rectangles it decomposes into would fold those rectangles
into the digest on every frame forever, which is the wrong price for art that
never changes.

### 22.4 Weather and Season

Weather renders inside the window and, sparingly, in the room:

- **clear** — one or two small clouds; the light pool is at full strength.
- **cloudy** — an overcast band across the upper pane, sky desaturated one
  step, light pool dimmed.
- **rain** — diagonal 1px streaks over the pane at a consistent angle,
  overcast sky, and slow droplets tracking down the glass; the room takes
  a cool tint.
- **snow** — flakes drifting on sine paths, brightest sky of the four, and
  a thin band of settled snow on the outside sill.

Season sets what is visible beyond the glass: blossom pink in spring, deep
green summer, ochre autumn with drifting leaves, bare branches and a
lowered sun in winter. It also nudges the sky ramps — a summer midday sits
higher and warmer than a winter one.

### 22.5 Themes

The room's palette and outside view come from a **theme**. The default
theme (`cozy`) ships to everyone. Further themes are communal grand items
in the shop (§21.8), funded together and switched by the room:

| Theme | Price | Outside |
| --- | --- | --- |
| `cozy` | — | a town rooftop skyline |
| `cabin` | 900 | pine forest and mountains |
| `seaside` | 1100 | a beach and a horizon of water |

A theme defines the wall, wainscot, floor, rug, and frame ramps plus the
silhouette drawn beyond the glass. Sky ramps, weather, and the celestial
arc are theme-independent — the hour of the day looks the same wherever
Makoto lives. Once funded, a theme is owned forever; `roomState.activeTheme`
selects among the owned ones and any caretaker may switch it, which is
broadcast so every room changes together.

In the shop, themes are the **Wall Styles** group of the Room tab (§13.2).
One row per theme, for its whole life: unfunded it carries the §21.8 pool,
funded it carries the switcher, and the one in use carries a badge instead of
a button.

### 22.6 Craft Rules

The backdrop obeys the same pixel-art discipline as the sprites, and these
are testable claims, not taste:

- Every colour comes from a named theme ramp; nothing is a literal in the
  renderer.
- Ramps are hue-shifted — shadows cooler, lights warmer — never a value
  slide of one hue.
- Dithering appears only in the sky's large gradients and only between
  adjacent ramp values.
- No banding: the wall falloff, floorboards, and light pool vary their
  band widths rather than running parallel edges.
- The pet must stay readable against every state of the room; the sky's
  darkest and lightest extremes are checked against the pet's outline
  value.
- Reduced motion freezes clouds, weather, twinkle, and transitions,
  holding the room at its current segment.

**The drawing vocabulary.** Outdoor scenes compose from primitives in
`src/game/scene/backdrop/paint.ts` rather than each one deciding these
again: `ramp` (hue-shifted three-value form ramp), `solid` (a shaded box
lit from one direction), `castShadow` and `shadowStrip`, `bands` (flat
regions with dithered seams), `tuft`, `pebble`, `roots` and `scatter`.

The primitives exist because the first two passes at these scenes broke the
same rules eight different ways, and a rule that lives in a comment is a
rule that gets broken. Each one is the fix for a specific failure:

- **Shade by form, never by distance from the outline.** Objects were
  drawn as a fill with a one-pixel highlight along the top edge whatever
  their shape — pillow shading, the cardinal sin. `solid` gives a lit
  face, a body and a shadow face from one light direction.
- **Ground is flat regions with dithered seams, not one stippled
  gradient.** A surface dithered edge to edge is a field of noise with
  nothing for the eye to rest on, and detail drawn over it cannot read.
- **Texture is clusters, never single pixels.** A lone scattered pixel
  reads as a rendering fault. `tuft` carries four silhouettes on purpose:
  one shape repeated across a field reads as tiling, and the eye finds the
  repeat immediately.
- **Every object throws a shadow.** Without one it is pasted onto the
  ground rather than standing on it. `castShadow` is for compact objects;
  `shadowStrip` is for wide flat ones, because an ellipse scaled to
  something as wide as a garden bed becomes sixty rows tall.
- **Light arrives from the sky, not from a spotlight.** It lands hardest
  near the horizon and falls away toward the viewer. Two soft cones at
  fixed positions on every venue read as torch beams on carpet, and at any
  real strength they wash every ground to the same pale film.
- **Palette entries are declared and integral.** Ramps live in the venue's
  own palette rather than being derived mid-render, and their channels are
  rounded — a palette entry carrying 236.4 never byte-matches the 236 that
  lands in the buffer, which is what the readability check compares.

### 22.7 Delivery Phases

| # | Phase | Deliverable | Done when |
| --- | --- | --- | --- |
| **B1** | Atmosphere core | `src/sim/atmosphere.ts` + tests | segment, weather, and season are pure, deterministic, and season-weighted |
| **B2** | Room and sky | Full architecture rebuild + dithered dynamic sky, sun/moon/stars/clouds | the room reads as a place at every hour; sky cache invalidates correctly |
| **B3** | Weather and season | Rain, snow, overcast, seasonal views | each forecast renders distinctly and the room tints with it |
| **B4** | Condition | Room warmth and dimming from derived state | a critical pet is visibly rough on the room before the meters are read |
| **B5** | Themes | Theme registry, `cabin` and `seaside` as grand items, switching | two caretakers fund a theme, switch to it, and both rooms change |
| **B6** | Venue framework | `venueAt` rotation, `Venue` abstraction, room refactored into the `home` venue, `garden` and `meadow` | `home` renders pixel-identical to before the refactor; every client draws the same venue on the same pet-day |
| **B7** | Funded venues | `beach` and `forest` as grand items joining the rotation pool | funding a venue adds it to rotation for every client; an unfunded venue is never drawn |
| **B8** | Four more places | `blossom`, `pond`, `shrine`, `mountain`; the night spent at home | each new venue holds §22.6's promises at every hour, weather and season; Makoto is in the room every night whatever the day's venue was |
| **B9** | The ballot | `venueBallots`, home-unless-voted, the weighted race, `POST /api/shop/vote`, the funded row becoming a ballot (§22.9) | an unvoted room never leaves home; two caretakers back different places and both browsers show the same odds and the same venue at the day turn; a vote never moves today's scene; the cap holds under concurrent votes without overcharging |

### 22.8 Day-Trip Venues

The same room every day, however alive, eventually reads as wallpaper. So
Makoto goes places: the room can plan a day out at a **venue**, a full
outdoor scene drawn under the same sky. Where a day is spent obeys both of
§22's governing constraints: it is **shared** (one draw per pet-day, from
data every client holds) and it is **presentation** (no `PetState`, no event
log — a venue changes what is behind the pet, never what the pet is).

**Makoto stays home unless the room votes it somewhere else.** There is no
home-or-away roll. An outing is not something that happens to a room; it is
something a room decides, the day before, by spending coins on the ballot
(§22.9). A day nobody backed is a day at home.

This is the rule the rest of §22.8 hangs off, and it earns its place three
ways. It makes every trip something a person chose and paid for, which is a
better reason to keep playing than waiting on a dice roll. It removes the
tuning problem entirely — under a random rotation each new venue makes every
*other* venue rarer, so growing the catalog quietly makes the room worse at
the thing it was grown for. And it gives home its meaning back: the default
state of the world, carrying the community's funded themes and decor, rather
than a percentage competing with the novelty.

**The draw.** `venueAt(seed, dayIndex, ownedVenueIds, tickets)` in
`src/sim/atmosphere.ts`, beside the weather forecast it mirrors. The runners
are the venues that are **both owned and backed**; with none, the answer is
`home`. Otherwise a single `RNG_PURPOSE.venuePick` draw walks the ticket
table — the same weighted walk `weatherFor` takes. `dayIndex` is
**`petClock`'s day index** (epoch days in the pet's zone — the same
arithmetic the weather forecast already keys on), and the runners come from
the venue catalog **in declaration order**, so the pick cannot depend on
array-order accidents. Like the forecast, the day's venue is fixed the
moment its `dayIndex` turns over — two caretakers a continent apart discuss
the same meadow.

Filtering on the pool *as well as* the tickets is what stops a stale or
hostile ballot from sending Makoto somewhere nobody paid to unlock.

**It is a race, not a tally.** The most-backed venue is the favourite, never
the winner: one ticket on the meadow against thirty on the mountain still
takes the meadow one day in thirty-one. Backing an underdog is a long shot
rather than a wasted coin, and the room that pooled hard for tomorrow still
gets a morning it did not expect.

**The pool is state, and that is fine.** Which venues are owned is mutable
server state, not a seeded fact — so determinism comes from the inputs, not
the function alone. `roomState` already broadcasts to every client (theme
switching depends on it); the venue pool and the day's ballot ride the same
object, so every viewer computes the same venue from the same
`(seed, dayIndex, pool, tickets)`.

**The venues.**

Each venue sets **its own horizon**, and that is what makes it a place
rather than a tint. A shared eye line with a shared recipe — sky, a thin
silhouette strip, one flat plane of ground — produces scenes that differ
only in colour, and at this resolution colour is not a location. So the
forest is roofed and hemmed in at 66, the meadow is almost all sky at 126,
the pond is almost all water at 62. What separates them is composition:
where the eye line sits, what breaks it, and how much of the frame each
element is allowed to take.

| Venue | Availability | Scene |
| --- | --- | --- |
| `home` | always | the room of §22.3, themes and decor unchanged |
| `garden` | free | enclosed backyard: a board fence and a shed fill the upper third so there is barely any sky, with boarded raised beds, a watering can and a robin on the rail |
| `meadow` | free | horizon down at the pet's feet under an enormous sky; hazed ridges, a worn track, stems rising off the bottom edge, birds |
| `blossom` | grand item, 700 | a cherry avenue of nine trees, a bough thrown across the top of the frame, a cast-iron lamp post, two benches and planted beds; the season does the work — bare, pink, green, red-gold — and petals drift in spring |
| `beach` | grand item, 800 | a rocky cove: a sea stack with a black pine leaning off it, a wet rock shelf of tide pools, weed and barnacles, a boat hauled up out of the water |
| `pond` | grand item, 850 | water owning the frame, stepping stones crossing it, lily pads, reeds at the near edge, koi drifting below the surface |
| `forest` | grand item, 950 | roofed clearing: canopy hanging from the top edge, two trunks running the full height with the pet walking *behind* them, dappled light, a fallen log, mushrooms |
| `shrine` | grand item, 1100 | a torii big enough to stand under, a shimenawa with paper streamers, paving courses, stone lanterns and a water basin |
| `mountain` | grand item, 1400 | the snow-capped cone far above the horizon, layered ridges, a lake holding its reflection with a boat on it, a shingle shore |

**Architecture.** A `Venue` supplies its named ramps and its back-to-front
draw layers; the current room becomes the `home` venue rather than a special
case, and must render pixel-identical through the refactor. Outdoor venues
draw the sky **directly** — no window, no pane. The sky machinery (§22.2)
is already theme-independent, so sun, moon, stars, clouds, weather, and
season reuse wholesale; weather renders full-bleed, and the window's light
pool generalizes to direct sun patches. The wander band is venue-defined:
the rug-inset rule of §22.3 generalizes to each venue's ground span, with
the same stage-scaled insets and the same clamp against the scene's edges.

Communal decor and grand furniture draw on `home` only — a kotatsu in a
meadow is a joke, not a place. Condition dimming (§22.7 B4) applies
everywhere: a struggling pet roughens the meadow exactly as it roughens the
room.

**The night is spent at home.** Whatever the day's venue, Makoto comes back
to its own bed: while `sleepReason === "NIGHT"` the scene is `home`, and the
caption — which reads from the same resolver, so the two can never disagree
— says nothing. A pet asleep in a field is not a place, it is an
oversight. Naps and lullabies deliberately do **not** relocate the scene:
they are minutes long and can strike at any hour, and cutting the meadow
away mid-afternoon to show a dark room, then back, would read as a bug
rather than as bedtime. A nap that runs past bedtime is already promoted to
`NIGHT` by the projection, so the pet is home by the time it matters.

**Funding.** Every venue but `garden` and `meadow` is an ordinary §21.8
grand item — the `funding` collection, the contribute route, the `FUNDED`
milestone, the top-three-contributors feed line — with one distinct effect:
on funding they join the rotation pool via `roomState` instead of placing an
object in the room. No new economy mechanics. In the shop they are the
**Places to Visit** group of the Room tab (§13.2), where a funded one reads
as somewhere Makoto can now go rather than as something bought. Their ids
**are** the venue ids, and the catalog constrains them to `VenueId` so a
drifting spelling is a compile error rather than a pool that quietly takes
coins for a place that can never be drawn.

**Visibility.** A small caption beside the difficulty line names the day's
location — *"Makoto is at the meadow today"* — so an away day reads as an
outing, not a bug. The sky's offscreen cache key gains the venue; the §22.6
readability check runs against each venue's darkest and lightest extremes;
reduced motion holds each venue's moving elements exactly as it holds the
room's.

### 22.9 The Venue Ballot

Once a venue is funded its shop row has nothing left to do — it becomes a
static badge, and the coins that bought it stop meaning anything. So the row
gets a second life: **caretakers spend coins to weight tomorrow's draw.**
This is the same move §21.8 already makes for wall styles ("a funded style
keeps its row and trades its pool for a switcher"), taken one step further —
a funded venue keeps its row and trades its pool for a ballot.

**Tickets.** Ten coins buys a venue one ticket for a given day, up to
**thirty per venue per day**. A venue with no tickets is not in the race at
all, which is what makes an unvoted day a day at home.

One ticket is enough to win an uncontested day, and that is deliberate: ten
coins is a single fulfilled want, so any room with one active caretaker goes
wherever it likes whenever it likes. Unlocking a venue buys **eligibility**;
the ballot buys the trip. The shop says so plainly rather than letting
somebody discover it after paying 1400 for a mountain.

The cap is an anti-whale device, and its height is the point. Too low a
ceiling and two caretakers backing different places deadlock with no way to
express who wants it more; at thirty the disagreement stays live and the
room negotiates — ten coins against three hundred is one-in-four, not a coin
flip. Nobody is obliged to spend it: a few tickets already tilts a day, and
that is what most days will look like.

**Free venues are votable too.** The ballot is open to everything in the
rotation pool, so `garden` and `meadow` can be backed like anywhere else —
they are the budget trip, not second-class. A ballot that only accepted
funded venues would let the room outvote its two free places 30:0 with the
very places they are meant to compete with.

**Votes weight tomorrow.** A vote cast on pet-day D applies to **D+1**. The
day's venue is fixed the moment its `dayIndex` turns over (§22.8) and
nothing may move it afterwards — a scene that cut away mid-afternoon because
somebody paid would break the one promise the rotation makes. Tomorrow also
means every caretaker's coins are still in play when the draw happens,
rather than the last voter of the day winning by turning up last.

**Show the odds, never the outcome.** Tomorrow's winner is computable the
instant the last vote lands — it is a pure function of a seed, a day and a
ballot everyone holds. Surfacing it would turn the race into a bidding war
with perfect information, where the play is always to vote last. The row
shows a venue's *share* of tomorrow and nothing more.

**One row per day, and no rollover.** The `venueBallots` collection is keyed
by the pet-day the tickets weight: a vote on day D writes the row for D+1,
and once D+1 arrives its row is simply never written again. There is no job
that rolls a ballot over, no document that mutates as the day turns, and a
**missing row is meaningful** — nobody voted, so every venue holds its one
ticket. This is the idiom §21.7's quest records and the weekly budget rows
already use: a new day simply has no row yet.

**Determinism.** The ballot rides `roomState` beside the venue pool, so
every viewer computes the same venue from the same
`(seed, dayIndex, pool, tickets)`. The broadcast carries the rows for
**yesterday, today and tomorrow**, and each client selects by *matching* the
day rather than by position — which is what makes the midnight turn seamless
through the room cache, and a stale broadcast harmless rather than a
divergence. Ticket counts arrive over the wire, so the draw clamps them:
negative, fractional, oversized and non-finite entries all collapse to
something every client agrees on.

**Paying for it.** Tickets are claimed **before** coins are charged, and
only what lands is billed. Votes are non-refundable (but see §22.11: a
holiday that keeps Makoto home pays its day's tickets back), so the failure
that must be impossible is taking coins for a ticket that did not fit; a ticket
counter briefly high harms nobody, since the ballot it belongs to is
tomorrow's. `POST /api/shop/vote` takes **tickets**, not coins — the cap is
denominated in tickets, so that is the unit the server clamps in — and is
rate-limited on both buckets like any route that spends.


### 22.10 The Family Wall

The home wall remembers. Every Makoto that has died hangs on it as a framed
portrait with a plaque, the way a house keeps its grandparents and
great-grandparents over the sideboard — the memorial page (§2.10) is the
archive; this is the living room's copy of it. Away venues carry none of it,
like the rest of the decor (§22.8).

**The portrait.** Every generation looks the same in life, so every portrait
is the same picture: the front idle frame's head and shoulders, put through
the §22.3 pixel filter (area-averaged, median-cut to 8 colours, on cream
paper where the sprite is transparent). It is generated once by
`npm run art:ancestors` into `scene/ancestors.generated.ts` at each of the
wall's frame sizes — the filter is re-run per size rather than the largest
picture being shrunk on the canvas, which turns pixel art to mush — and the
script and `art:portrait` share one filter module, so the two pictures on
the wall are made the same way.

**A Sage's portrait.** A generation that died a Sage (§2.8) hangs wearing its
beard. The script generates a second set from the same frame, with
`sageBeard` composited at the frame's `beard` anchor, placed exactly as the
room places it (`engine/placement.ts`) and the frame's own mouth kept in front of
it (§21.9), then put through the same filter. It is never hand-drawn, so it stays in step with the beard. Both sets share one
palette, cut from their two largest pictures together, with the beard's
`#ffffff` pinned into it on top of the 8 colours the cut finds. Unpinned, the
beard's white fell into one box with the paper and the `#e0e0e0` belly and
came out as neither. `FamilyWall` picks the set per slot, and the sepia fade
applies unchanged.

**Slots.** The wall is 260 pixels wide and already holds a window and a
picture, so it has room for five ancestors, largest and most recent first,
shrinking with distance the way memory does. The pet stands in front of the
middle of that wall — an adult's silhouette spans 138 pixels and reaches up
to y = 34 at the ear tips, y = 51 between them — so the pictures keep to
the two side columns and the strip above the pet's head, where they can be
seen wherever the pet wanders. Slot geometry is fixed; a slot whose generation does
not exist yet is empty wall.

| Slot | Who | Art | Frame (outer, with 2px moulding) | Plaque width | Fade |
| --- | --- | --- | --- | --- | --- |
| 1 | parent | 32 | 36×36 at (222, 6) — high, right of the window | ≤ 36 | none |
| 2 | grandparent | 24 | 28×28 at (108, 13) — between the picture and the window, at head height, so its plate hangs *over* the frame | ≤ 52 | 0.30 |
| 3 | great-grandparent | 20 | 24×24 at (8, 14) — left of the picture | ≤ 32 | 0.50 |
| 4 | 4th | 16 | 20×20 at (10, 52) — below slot 3 | ≤ 28 | 0.65 |
| 5 | 5th | 16 | 20×20 at (230, 54) — below slot 1, above the lamp | ≤ 28 | 0.80 |

Older generations than the fifth stay on the memorial page. The frames use
the picture's moulding (§22.3), lit top-left; the fade is a blend of the
portrait's palette toward sepia, applied per slot, so the same picture reads
as an old photograph the further back it hangs.

**The plaque.** A brass plate under each frame — over it for slot 2, whose
frame sits where the ears and crown reach, so the name stays clear of them —
centred on the frame, engraved with the generation's name in capitals. The room's 7px font would need 42 pixels
for "MAKOTO" alone, so plaques use a **3×5 pixel font** (`engine/tinyfont.ts`,
4 pixels per character): capitals, digits, space, hyphen and underscore —
the §8.5 name alphabet — with diacritics folded away (É → E) and any other
letter shown as a hollow box rather than dropped. A plate is as wide as its
name needs, never narrower than its frame, and never wider than its slot
allows; a name that would not fit is cut to the characters that do (slot 2
holds 12, slot 1 eight, slots 4–5 six). The full name is always on the
memorial page. A
generation sealed without a name reads `UNNAMED`, as the memorial has it.

**Data.** `RoomView` carries `ancestors`: the sealed generations newest
first, at most five, as `{ ordinal, name, sage }` — read from the `generations`
collection with the rest of the room, and re-announced through the same
`room` message when a generation is sealed (§7.2), so the new frame goes up
on every wall the moment the gravestone does. `sage` is true when the
memorial's `finalStage` is `SAGE`. That stage is frozen at sealing, beside the
quirks, from the same stage of death that blesses the successor's egg (§2.8).
A generation sealed before it was recorded has none, and hangs plain. The
scene keeps the ancestors with its decor. The digest (§10.1) repaints the room
when the list changes, like any other decor change. Which slots hang a Sage
is folded into it in so many words (`wallKey`), because a picture lands as a
blit that looks the same whichever set it came from.

### 22.11 Holidays

A small calendar of dated holidays, each returning every year without a code
change:

| id | Day | Costume | Staff |
|---|---|---|---|
| `valentines` | Feb 14 | black fedora, burgundy smoking jacket | brass mic stand |
| `halloween` | Oct 31 | wizard hat and robe | wizard staff |
| `thanksgiving` | the 4th Thursday of November | pilgrim hat, cranberry cape | harvest staff |
| `christmas` | Dec 24–25 (Christmas Eve and Day) | Santa hat and coat | candy cane |
| `newYear` | Dec 31–Jan 1 (New Year's Eve and Day) | party hat, midnight tuxedo | sparkler |

New Year's Eve has fireworks too, below. Like venues (§22.8), a holiday is
**presentation**: it is derived from the pet's calendar day, which every
client and the server already hold, and nothing about it enters `PetState` or
the event log.

**The calendar.** `src/sim/holidays.ts` holds `HOLIDAYS`, each an id with a
rule: a fixed `{ month, day, days? }`, or an nth weekday
(`{ month: 11, weekday: 4, nth: 4 }` is the 4th Thursday of November, with
Sunday 0). A fixed date lasts `days` days from its start (one if unset), and a
span may cross the year end: New Year's is `{ month: 12, day: 31, days: 2 }`.
`holidayOn(dayIndex)` answers "which holiday is it" for the pet's
`dayIndex` (§22.1) and is the only place that answers. `holidaysOn` lists every
match, and a test holds it to at most one on every day from 2026 to 2100, since
an overlap would hide a holiday silently. Everything keyed on the day (home all
day, the closed ballot and its refund, the once-a-day feed line) applies to
each day of a longer holiday on its own.
The index is epoch days, so `civilFromDays` (`clock.ts`) inverts
`daysFromCivil` to read the month and day back. A holiday therefore starts and
ends at the pet's midnight, wherever the viewer is.

**Home all day.** `sceneVenueAt` returns `home` on a holiday, whatever the
tickets say, so the scene and the caption (both read it) agree.

**The scene.** A holiday's `HolidayScene` (`scene/holidays/`) replaces the
room's dressing for the day:

- its `theme` stands in for the home theme. It is a `RoomTheme` like the
  others, hue-shifted (§22.5), but kept out of `THEME_IDS` and the shop. The
  `BackdropKey` carries `holidayId`, so the composed-room cache and the
  repaint check turn over with it;
- the communal decor and grand furniture (§13.2, §21.8) are not drawn: the
  lamp, the tank, the plant, the picture, the window seat, the kotatsu and the
  family wall all stay off the walls for the day. The scene's `props` are
  drawn instead, each behind or in front of the pet, and a `flicker` prop
  breathes a warm glow around itself;
- the window gets its night touches from the scene: a tint for the moon, and
  bats crossing the pane. Everything here freezes under reduced motion (§10.1)
  like the rest of the room.

**The costume.** On a holiday Makoto wears the scene's costume all day, a
robe and a hat in the Sage's beard's style. The draw order is robe, then the
elder's brow tufts, then the Sage's beard, then the hat, and robe and hat go
through the frame's mask like the beard does (§21.9), so the cup, the
controller and the quilt still stand in front of them. The costume hat takes
the place of the worn cosmetic (§13.2) for the day, and a frame whose art
already wears a nightcap keeps it.

**The ballot.** A vote for a holiday is rejected with `HOLIDAY`, charging
nothing, and the shop closes that day's ballot rows with the same line,
"Makoto is staying home for Halloween." Tickets that exist from before the
rule are paid back: the leader's tick claims the marker `holiday-refund:<day>`
before anyone is paid, as the Sage's ascension does (§2.8), then credits each
caretaker what they spent on that day's row. It pays at most once a day,
across leaders and restarts.

**The greeting.** The caption slot that holds "Out at…" reads
"🎃 Happy Halloween!" all day, from a per-holiday copy table. The feed says
once per pet-day, per browser, that Makoto is dressed up as a wizard. The
status line is unchanged.

**New Year's Eve's fireworks.** `fireworksAt(clock)` is true from 23:00 on
Dec 31 until 01:00 on Jan 1, pet time. While it is, the window draws shells
that rise and burst into fading sparks, in the New Year scene's
`window.fireworks` palette; the room around them is New Year's, which covers
both days. It is a presentation moment, not a holiday day, so it rides the
backdrop's key and not a holiday. Reduced motion
holds one burst, in the palette's first colour.

**Fonts.** Each holiday's display face is declared in every page's stylesheet
but with preloading off and its `font-family` applied only under its own
`data-holiday`, so a browser fetches it on its own day and on no other (checked
in e2e/winter.spec.ts).

**The page.** The whole UI dresses up, not just the canvas. The root element
carries `data-holiday="<id>"` while `holidayOn` says so: the server sets it
when it renders, from `PET_TIMEZONE`, so there is no flash of the ordinary
theme, and the client keeps it in step from the stream's zone, across the
pet's midnight. The layout therefore renders per request. Every override lives
under that attribute in one stylesheet (`src/app/holidays/`), as token
overrides and additive decoration, so nothing leaks into other days. The
display font is declared through `next/font` every day with preloading off,
so another day pays only the few bytes of its `@font-face`. The care buttons'
and the feed's emoji come from the holiday's icon table; their labels and
accessible names do not change.

### 22.12 Worn Garments

A body costume is worn, not pasted on. It used to be one fixed sprite hung in
front of the pet, so the arms and the body's edges showed around it and it read
as a sticker. A **garment** is drawn from the pose's own silhouette: every fur
cell of the body below the neckline is repainted in the garment's ramp, so the
arms become sleeves, and the outline stays on top, so the cloth follows every
contour. A holiday's scene supplies a `Garment` as data (`costume.robe`); the
rules are `src/game/scene/garment.ts`.

**Regions.** `npm run garment-regions` (after `npm run atlas` and
`npm run head-anchors`) reads each pet frame's pixels and writes
`garment.generated.ts`, using `scripts/head-parts.ts` for the mouth and the
eyes. Each frame is read back onto its own art grid first (a native cut sits on
5.5px cells starting some pixels in). Then:

- the **neckline** is the row under the mouth, never nearer than two rows under
  the eyes, and the beard's anchor stands in where no mouth shows;
- the **fur** that is dressed is every 4-connected region of fur below the
  neckline, with outline, props and transparency as walls: the body, and the
  arms an outline sets apart from it. Only the tail stays fur, found as the
  tall region on the right, at least five rows, which no arm is;
- the **feet** are the bottom rows whose fur runs are narrow and split in two,
  and stay bare. The last body row above them is the garment's last;
- the **paws** are an arm's bottom edge against the body, found as an interior
  horizontal outline run. The fur above it is the bare paw and the row above
  that the cuff. A pose whose arm is raised or hidden uses the pose's standard
  arm instead, and none where that would sit above the collar.

A frame in bed, under a nightcap, in the dust bath or under the ice pack wears
no garment.

**The Garment type.** A ramp of cloth, collar, trim and line, with an optional
cuff colour (the trim by default) and shirt (the cloth by default), and the
optional pieces each costume chooses:

- an open **slit**, five columns wide, per facing, where the fur shows, with
  trim on each side, closing five rows above the floor on a seated pose;
- a **front pattern**, painted over the cloth from the neckline down: lapels, a
  shirt front, a bow tie, a button, a closed seam, an opening that widens. Each
  row is a string over the body's columns with the letters c cloth, l collar,
  t trim, k line, s shirt and f for the fur showing through; `rest` repeats the
  last row down to the hem, and a pose in the lap has a shorter set of rows of
  its own, which is how a seam or an opening closes above it. It touches only
  cells already painted cloth, collar or trim: never the collar's top line, a
  cuff, a paw, an outline or a prop;
- a floor-length **skirt** that widens below the waist and closes over the legs
  in one bell, ending in an outline row on the first foot row so only the toes
  show. An open slit or front pattern stays open above the last row of cloth, so
  a coat still reads open while its hem closes;
- **cuffs** above bare paws, or sleeves to the paw;
- a **belt** with a buckle, two rows above the hem;
- **tails** and flare past the hem;
- a **hem pattern** on the last rows of cloth, which a seated pose can lift a row.

**The Sage's cloak.** A Sage with no holiday costume wears `SAGE_CLOAK`
(`src/game/scene/sageCloak.ts`) in the robe's place: a floor-length red coat
with sleeves to cuffs and bare paws, an open slit under the beard, and black
flame tongues rising from the hem. A holiday's robe replaces it for the day,
and an elder never wears it.

The white belly maps to the cloth too: it is a marking, not light.

**Drawing.** The room paints the garment once per frame and holiday into its
own canvas, behind the frame's prop and mouth masks, and blits it from there,
so a paint allocates nothing and a still room stays still for the digest
(§10.1). Brows, beard and hat go on over it. The beard is cut a cell clear of a held
cane or staff's rectangle, since the stick and the paw stand in front of the
moustache's end.

---

## 23. Dynamic Difficulty

The pet is balanced for a small group. Each caretaker may restore at most
`CARETAKER_WEEKLY_BUDGET_DAYS` (4) days of decay per need per rolling week
(§2.5), while the pet spends 7 days of decay in that week — so two committed
caretakers sit just above water and the game has tension. A crowd breaks
that: ten caretakers can supply forty days against a demand of seven, and
Makoto simply sits at 100% forever. Nothing is at stake, so nothing means
anything.

Difficulty therefore follows the size of the community that is actually
caring for the pet.

### 23.1 The Rule

Let **P** be the **presence-weighted** number of **named** caretakers over
the last `BUDGET_WINDOW_DAYS` (7) pet-days: each named caretaker contributes
the fraction of those days on which they performed at least one care action,
so someone here every day counts as one and someone who looked in once counts
as a seventh of one. The people who supply care are exactly the people who
should set the demand, and *how much* they supply is how much of the week
they are there for.

Named, because a caretaker is a cookie (§8.1) and every device, browser and
private window mints a new one: the first community of ten people read as
fifty-three caretakers and carried a pet tuned for fifty-three. A nickname
(§8.5) is set once per person and is unique, so it is the closest thing the
game has to a person. Anonymous caretakers still care and still score; they
just do not raise the bar.

**Weighted, because attendance is not supply.** The rule this replaces asked
only whether someone had acted at all in the window, which credited a single
Monday visit with the entire following week. A link shared somewhere, a wave
of curiosity, fifty people looking in once — and the bar stayed at 4× for six
days after every one of them had gone, carried by the handful who stayed. The
same players who were hardest hit were the ones who had not left. Presence
answers the question difficulty is really asking — *how many caretakers'
worth of week does this pet have?* — and it is not a penalty on newcomers:
a visitor who keeps visiting becomes a whole caretaker at exactly the rate
they become one.

The figure is carried in **thousandths of a caretaker** (`presencePermille`),
because a seventh of a caretaker is the smallest step it can take and §4.2
forbids the sim carrying it as a fraction. The whole-caretaker head count is
still measured and still recorded — it is what the meter names (§23.3) — but
it no longer sets the multiplier. They are two different facts about the same
week: how many people helped, and how much week they add up to.

That window is **bucketed by pet-day rather than continuous**: it holds seven
day buckets and advances one at each pet-midnight, so the effective lookback
oscillates between six and seven days and a cohort ages out together. This is
not an approximation of a smoother rule — it is the same arithmetic
`budgetRemaining` (§2.5) applies to each caretaker's allowance
(`day - (BUDGET_WINDOW_DAYS - 1)`), so supply and demand share their
boundaries and step in phase instead of drifting apart. A consequence worth
naming: difficulty can fall at a pet-midnight when a cohort ages out, and
never mid-day. It only ever falls that way, so no one can be stranded by it. Need decay is then multiplied
by:

```
careMultiplier(P) = clamp( (max(P, 2) / 2) ^ 0.75 , 1 , 4 )     ; rulesets 1 and 2
careMultiplier(P) = clamp( (max(P, 2) / 2) ^ 0.75 , 1 , 2 )     ; ruleset 3, DIFFICULTY_CEILING_V3
```

**Between whole caretakers the published table is interpolated**, in
integers. Without that, presence would be pointless: a seventh of a caretaker
at a time, floored to whole people, throws away six sevenths of every
measurement. Interpolation is linear between neighbouring entries and every
whole-caretaker input still lands exactly on its own entry — which is also
what lets a history recorded before this rule replay to the multiplier it was
lived at, since that rule credited every caretaker with a whole week and
converts straight across (§23.2).

These are the measured consequences, taken from the §16.2 abandonment
scenario rather than estimated. Read the first column as *caretakers' worth
of week*, not as a head count — thirteen people who each turn up one day a
week are 1.9, not 13:

| Caretakers | Decay | Full → first critical need | Abandoned → dead |
| --- | --- | --- | --- |
| ≤ 2 | 1.00× | ~30h | ~46h |
| 3 | 1.36× | ~23h | ~37h |
| 4 | 1.68× | ~15h | ~30h |
| 6 | 2.28× | ~11h | ~23h |
| 8 | 2.83× | ~9h | ~20h |
| 9 | 3.09× | ~8h | ~19h |
| 10 | 3.34× | ~7h | ~18h |
| ≥ 13 | 4.00× | ~6h | ~17h |

Death compresses less than decay does, and deliberately so: once the needs
bottom out, health drains at a rate set by the size of the deficit, not by
how fast the pet got there. A crowded pet therefore reaches its first
critical need almost four times sooner but still leaves the better part of a
day to answer the alarm. A missed night is survivable at every community
size; a missed day is not.

Three properties are deliberate:

- **A floor of 1×.** A shrinking community never gets an *easier* pet than
  the baseline. §2.5's premise — that one person cannot carry a week alone —
  survives at every population.
- **A ceiling of 4×.** (Ruleset 3 lowers it to 2×, below.) Past thirteen active caretakers the pet stops getting
  harder. Without a cap, a popular week would demand literal round-the-clock
  cover and punish the very success that produced it. (The cap was 3×, met
  at nine; the first community of ten sat on it and asked for more.)
- **A sub-linear curve.** Holding the two-caretaker tension exactly would
  mean scaling decay linearly with P; the 0.75 exponent keeps real pressure
  while leaving a margin that a distributed group can actually cover.

The multiplier scales the decay of **hunger, hygiene and joy** — the needs a
larger community can actually supply more of (`MULTIPLIED_NEEDS` in
`tuning.ts`). **Energy is exempt**: §2.7 has the reasoning and the failure
that made it necessary. Energy recovery during sleep and health regeneration
are untouched.

**The night is exempt (ruleset 2).** During the schedule's SLEEP phase
(midnight to 6am) need decay uses the baseline multiplier, 1000‰, whatever
the population; the WAKE phase keeps the full scaling above. The reason is the
one that exempts energy. §23's premise is that a bigger community can supply
more care, and nobody can supply any to a sleeping pet: `FEED`, `PLAY` and
`CLEAN` are refused while it sleeps (§2.5, §2.7). A night at 4× nevertheless
cost an elder over a third of its hunger bar (`36 × 1.2 × 4 × 2,160` against a
bar of 1,000,000), a bill that falls due in the one stretch of the day when
nobody can pay it, and that the day's care then had to make up. The phase is
read from the schedule, not from `asleep`, so a nap in the afternoon is still
the day. This is the night only: a waking gap at 4× is as costly as it ever
was, and an eight-hour one still kills an elder in a room of twenty.
The table above barely moves: a pure-neglect pup runs out of its first need
inside the first waking day, and the death times shift by under two hours at
three to four caretakers and are unchanged from eight up.

Each caretaker's weekly budget, however, **scales with it** (§2.5). An earlier
draft of this section held the budget fixed per person on the grounds that "a
larger community supplying more total care is the entire point" — which is
true, and is about headcount, not about each person's cap. Holding the cap
fixed while demand scaled meant the design's central ratio drifted from 1.75
caretakers to 7.00 across this table's range. Total supply still rises with
headcount; what no longer rises is the share of a week one person must carry.

**The ceiling is 2× (ruleset 3).** From ruleset 3 `careMultiplierPermille`
stops at `DIFFICULTY_CEILING_V3`, 2000‰, and the cap applies wherever the
multiplier is read: need decay, the caretaker's weekly budget (so supply and
demand stay matched, the same reason the budget scales at all) and the care
quests' bar (which reads what decay reads). The table and the interpolation are
unchanged below the cap, so the table's entries from six caretakers upward read
2.00× under ruleset 3. The ceiling was lowered because at 4× one eight-hour
waking gap starved an elder in a room of twenty, so the better the community
did the less any lapse was survivable. The night exemption stays. Past the cap
the multiplier no longer moves with presence, so `worthRecording` reads the
ruleset too; it still records whenever the head count changes, because the
count is shown beside the multiplier (§23.3) and sizes the quests' hands.

### 23.2 Determinism

`state(t) = project(fold(reduce, snapshot, events), t)` (§4). A live
population read at projection time would break that outright: replaying the
same log tomorrow would find a different number of caretakers and produce a
different pet. So the population enters the simulation the only way anything
does — **as an event**.

- `PetState.populationPermille` holds the figure the simulation is currently
  using, and `PetState.population` the head count beside it. Three eras of
  history therefore have to fold correctly, and do:
  - Before §23 — neither field. Reads as the baseline (2), as it always did.
  - Before §23.1's presence weighting — `population` only. That rule counted
    every caretaker as present for the whole window, so `population × 1000`
    *is* its presence figure, and the interpolated table lands exactly on the
    same entry it did. Byte-identical.
  - Now — both, with `presencePermille` on the event.

  `POPULATION` events that predate presence weighting therefore need no
  backfill and no migration, and none has been done.
- The leader re-evaluates the community **hourly** and appends a `POPULATION`
  event only when the resulting multiplier moves by at least
  `DIFFICULTY_STEP` (0.1×) — measured on presence, since presence is what
  the multiplier reads. The log records *changes in difficulty*, not a
  heartbeat. This matters more than it did: presence moves in sevenths, so a
  rule that recorded every change would write an event most hours.
- `careMultiplier` is a **hardcoded integer table** in per-mille, not a call
  to `Math.pow` at runtime: ECMA-262 leaves `Math.pow` implementation
  approximated, and a one-ULP difference between engines is exactly the kind
  of drift §4.4 exists to forbid. Decay scales by integer arithmetic
  (`round(rate × permille / 1000)`), and the interpolation between table
  entries is integer arithmetic for the same reason — presence is measured in
  thousandths precisely so that no fraction of a caretaker ever becomes a
  float in `src/sim` (§4.2).

**The ruleset version.** Some changes alter how a pet lives or dies, and an old
log has to keep folding to the state it always folded to (§16.3). Each of
those is gated on `PetState.rulesVersion`, which is optional, reads as 1 when
absent, and is never defaulted into genesis (that would change every golden
fixture). A leader-appended `RULES` event, carrying `version`, sets
`rulesVersion = max(current, version)`; a lower or equal version is a fold to
nothing. `CURRENT_RULES_VERSION` in `tuning.ts` is the version the leader
records, and `RULES_SINCE` names the version that introduced each gated rule, so
no call site carries a bare number.

The append follows `ELDER_RAMP` (§2.3) exactly: the runtime offers it on each
observation while the state's version is behind, and `engine.recordRules`
re-checks under the write lock on the settled state, so two leaders, a retry
or a restart cannot double-append, and losing Redis recovers the version from
the log. A generation alive when a new version ships gets its event at release;
a new one just after it hatches.

**A future rule change bumps `CURRENT_RULES_VERSION` and gates on the new
number. It does not add an event type of its own.** `ELDER_RAMP` stays as it
is; it predates the convention and carries a tick, which a version cannot.

Ruleset 2 (0.6.0) holds three rules: the night exemption (§23.1), the FRAIL
elder's 80% cap and the cause-of-death order (§2.3).

Ruleset 3 holds two: the community multiplier's 2× ceiling (§23.1) and the
elder hold line's 75% cap, 70% for FRAIL (§2.3). It reaches a pet through the
same `RULES` event, so a log without `RULES{3}` folds byte-identically.

Ruleset 4 (`RULES_SINCE.SAGE`) holds the meditation and the Sage (§2.8): the
two days of stasis, the `SAGE` stage with its adult decay rate and flat 65%
line (§2.3), and the wish that lapses mid-meditation without a joy debit
(§25.2). It is the first rule whose start is a time, and it still adds no event
type: the fold records the tick of the first `RULES` event at version 4 or
later as `PetState.sageRuleFromTick` (`??=`, so a duplicate changes nothing),
because the rule has to begin from when it arrived for a pet already past day
40, and a version alone cannot say when that was. The field is absent, not
null, in every older history, and a log without `RULES{4}` folds
byte-identically: it never meditates and stays an `ELDER`. The Sage's coins
and the blessing's egg (§13.1, §2.8) are server-side and touch no fold.

Ruleset 5 (`RULES_SINCE.DEEP_STILLNESS`) makes the meditation's second day
whole and untouchable (§2.8). It is a time as well, and the same shape: the
fold records the first `RULES` event at version 5 or later as
`PetState.deepStillnessFromTick` (`??=`), because a pet already in its second
day when the rule arrives is restored then, not on a moment it already lived.
The field is absent in every older history, and a log without `RULES{5}` folds
byte-identically: day two restores nothing and still takes a pat.

### 23.3 Visibility

Rising difficulty must never feel like a silent nerf. The derived state
exposes both the population and the multiplier, and the UI states them
plainly beneath the meters — *"9 named caretakers this week · Makoto needs
3.0× the care"* — so a needier pet reads as a bigger community rather than a
bug. When the multiplier is 1.00× the line simply names the community size.

The line also points at device linking (§8.1) — *"on two devices? link
them"* — for any viewer with an identity to link. The count is per cookie
and nicknames are unique, so a phone and a laptop are two named caretakers
until they are linked, and the first question the number provokes in a
crowded room is whether phones and laptops are being counted twice. Linking
existed and was unfindable from the number that raised the question; the answer now sits beside it, and the
link opens the panel rather than landing on a prompt to open it.

The number on that line is the **head count**, not §23.1's presence weighting,
and that is the right choice even though it is not the number the multiplier
reads. "Nine named caretakers this week" is a true and legible fact about the
room. "6.4 caretakers' worth of week" is neither, and a line that has to be
explained before it can be read is worse than one that states a little less.
The multiplier beside it is the part players act on, and it is exact.

Directly beneath sits the other half of the same picture — this caretaker's
own remaining allowance (§2.5). Demand, then supply.


---

## 24. Caretaker Titles

Among five friends, the leaderboard stops motivating the moment it
stabilizes: everyone knows who is #1, and that rarely changes. Titles give
every caretaker a niche orthogonal to raw score — earned by *how* you play,
not how much. They are **contested**: each title has exactly one current
holder, it can be taken, and losing it is itself an event. Standings are
**per-generation**: a new egg wipes every slate, so each death gives the
whole community a fresh shot at every title, and the memorial records who
held what when the pet died.

Titles are server-side derived data. Nothing here touches `PetState` or the
event log; the fold does not know titles exist.

### 24.1 The Roster

| Title | Chip | Held by whoever has the most… |
| --- | --- | --- |
| Night Nurse | 🌙 | accepted care actions between 0:00 and 6:59 pet-local |
| Chef | 🍳 | favorite-food FEEDs (the generation's quirk) |
| Groundskeeper | 🧹 | CLEANs |
| Sandman | 🎵 | LULLABYs that actually put the pet to sleep |
| Cuddler | 🤗 | PETs |
| Wish Granter | ⭐ | pet wants fulfilled (§25) |

Two definitions are deliberately narrower or wider than the obvious one:

- **Night Nurse counts any accepted care action**, not just MEDICATE. A
  MEDICATE-only rule would be a sickness lottery — the pet must happen to be
  sick between midnight and seven, which whole generations may never see.
  The point of the title is "was there at 3am", not "won a dice roll".
- **Sandman counts only lullabies that transitioned the pet to sleep.** A
  night lullaby sung to an already-sleeping pet validates but applies
  nothing; counting it would make the title farmable by cooldown-paced
  no-ops. The write path detects the transition from the care outcome's
  `SLEPT` milestone.

A title with no qualifying action yet has **no holder**, and every surface
renders that state plainly. The minimum to hold a title is a count of one.

### 24.2 The Contest

The holder is whoever *first* reached the current maximum count: a
challenger takes a title only by **strictly exceeding** the holder's value.
Ties keep the incumbent — being first is worth something, and the strict
rule is also what makes the claim a race-free compare-and-swap (§24.3). A
holder raising their own count keeps the title silently; a takeover is
announced everywhere: *"🌙 Emilio took Night Nurse from Ana"*.

At death, the final holders are frozen into the memorial exactly as quirks
are (§21.4): written once at seal time as an optional field, no backfill,
older generations simply lack it.

### 24.3 Counting and Claiming

Counting follows the incremental-counter idiom the leaderboard established
(§2.11): stats are `$inc`'d on the care write path, never scanned from the
event log. A shared helper — called from **both** `/api/care` and
`/api/play`, the two routes that already call `recordContribution` —
classifies each accepted action into the titles it advances (the night
window comes from a new `localHourAt` in `src/server/schedule.ts`, the only
timezone-aware module; the favorite-food check from `quirks(seed)` and the
event's `itemId`).

Two collections in a new `src/server/titles.ts` (house module conventions:
own accessors, `ensureIndexes` guard, test reset seam):

- `titleStats` — `{ generationId, caretakerId, counts: { [titleId]: n } }`,
  unique on `(generationId, caretakerId)`. The increment is a
  `findOneAndUpdate` returning the post-increment value — an `updateOne`
  cannot say what the new count is, and the claim needs it.
- `titles` — `{ generationId, titleId, caretakerId, value, takenAt }`,
  unique on `(generationId, titleId)`. The claim is a single atomic
  `findOneAndUpdate` guarded by `value $lt` the challenger's new count,
  returning the **prior** document. The prior holder must come from that
  same atomic operation: a separate read can name the wrong loser under two
  concurrent takeovers. The takeover message is published only when a prior
  holder existed and differs from the winner. First claim inserts via the
  duplicate-key retry `records` uses. Under concurrent care writes the two
  `$inc`s produce distinct values and the `$lt` guard resolves either
  arrival order to the same winner.

The takeover broadcast is a pure `title` message on the existing fan-out —
the `record` message's shape and lifecycle, carrying winner, loser, title,
and value, with nicknames resolved through `nicknameMap`.

### 24.4 Visibility

- **Presence.** `presenceView()` joins current holders beside the nickname
  lookup it already does, so every presence message carries each watcher's
  titles. The `👥 N watching` pill becomes an expandable list — names, title
  chips, and the current generation leader's crown, honoring §2.11's
  original promise now that a presence list finally exists.
- **Leaderboard.** A Titles block using the records section's row
  conventions: `title · holder · count`.
- **Feed.** Takeover messages render live; titles are not milestones, so
  they are live-only in the feed, like records — the durable record is the
  holder itself, visible in presence and leaderboard.
- **Memorial.** Each sealed generation lists its final holders.

### 24.5 Delivery Phases

Same rules as §20: green typecheck, lint, and tests per phase, one commit
per seam.

| # | Phase | Deliverable | Done when |
| --- | --- | --- | --- |
| **T1** | Titles server | `titles.ts` (stats, CAS claim, announce), `localHourAt`, `title` message | concurrent-write test yields one holder and the true prior holder; night and Sandman classification unit-tested |
| **T2** | Wiring | both routes through the shared helper, memorial freeze, `presenceView` join | a sealed generation records holders; Wish Granter counts once §25's helper lands |
| **T3** | UI | presence list with chips and crown, leaderboard block, memorial | e2e: a title changes hands and re-renders in presence, leaderboard, and feed |


---

## 25. Pet Wants

Everything the pet has ever said to its caretakers is a complaint: a meter
falls, an alert fires, someone fixes it. Wants give Makoto the other half
of an interior life — the pet occasionally *asks for something*: a food it
is craving, a game it feels like playing, a cuddle, a dust bath. Granting
the wish inside its window pays a joy bonus, coins, and a delighted
animation. Letting it lapse costs a small, real slice of joy: the user
chose genuine stakes over a cosmetic sulk, and the difference is what makes
a want a request rather than a decoration.

### 25.1 The Want

Pet-days divide into fixed windows of `WANT_WINDOW_TICKS` (540 ticks —
90 minutes), indexed globally: `windowIndex = floor(tick /
WANT_WINDOW_TICKS)`, genesis-anchored like `petDay` (partial windows at DST
shifts are accepted and documented, not special-cased). A pure
`wantAt(seed, windowIndex)` in `src/sim/wants.ts` decides each window with
two independent draws, exactly the `ambient.ts` shape: an odds draw against
`WANT_ODDS_P32` (≈1/3 of windows), then a weighted pick:

| Want | Fulfilled by | Weight |
| --- | --- | --- |
| `crave-food` — a specific food item | FEED with that `itemId` | 3 |
| `play-game` — a specific minigame | a finish of that game | 2 |
| `cuddle` | PET | 2 |
| `dust-bath` | CLEAN | 2 |

`crave-food` picks over `FOOD_ITEM_IDS` excluding the generation's disliked
food — the pet does not crave what it hates — and may land on the favorite,
in which case fulfilling it stacks both bonuses: a rare, accepted jackpot.
The draws use one `RNG_PURPOSE` each, the ambient convention: `wantOdds`,
`wantPick` (the kind), and `wantItem` (the food or game within the kind) —
never a reused purpose, which would collapse "independent" draws into one.
`wantAt` is **schedule-free**: the sim never asks what hour it is. Whether
a window actually *opens* is the leader's decision (§25.2), because waking
hours are schedule knowledge the sim deliberately lacks (§4.5).

### 25.2 Lifecycle: Leader-Appended Fold Events

A want that can debit joy must live in the fold, and §23.2 already names
the only honest way in: **as an event**. Two new event types, appended by
the leader, folded by the reducer — the `POPULATION` precedent, not
milestones, because milestones are assertions and can never change state:

- `WANT_OPENED { windowIndex, want }` — appended at the first tick of a
  window whose `wantAt` drew a want *and* whose span the leader's schedule
  places in waking hours, *and* only while the pet is born and alive
  (`isAlive` — no cravings from an egg, no debits against a corpse mid-
  mourning; on death an open want simply dies with the generation, no
  `WANT_EXPIRED` appended), *and* only in a window that keeps clear of an
  elder's meditation (`windowClearOfMeditation`: it ends by the meditation's
  first tick or starts at or after its end, §2.8), since a meditating pet
  turns away the care a want asks for. Sets `PetState.wantOpen`.
- `WANT_EXPIRED { windowIndex }` — the trigger is **state-shaped, not
  calendar-shaped**: whenever `wantOpen` is set and the clock stands at or
  past its window's end, the leader appends the expiry — late is legal, so
  a want left open across a leader outage is expired by whichever leader
  next observes it, *before* any newer window may open. Subtracts
  `WANT_EXPIRY_JOY_DEBIT` from joy through the standard `[0, NEED_MAX]`
  clamp and settles the window.

**The reducer's rules are exact, and they are the idempotence guard** —
spec text, not implementation detail, because two honest readings would
fold the same log differently. State carries two optional fields:
`wantOpen: { window, kind, itemId? } | null` and `wantSettledWindow:
number | null`, a monotonic high-water mark set by *both* ways a window
can settle:

- `WANT_OPENED { W, want }` folds only when `wantOpen == null` **and**
  `W > wantSettledWindow` (an absent mark reads as −∞). Otherwise a no-op.
- `WANT_EXPIRED { W }` folds only when `wantOpen != null` and
  `wantOpen.window === W`: applies the clamped debit, sets
  `wantSettledWindow = W`, clears `wantOpen`. Otherwise a no-op. A want that
  lapses while the pet is meditating settles the same way but takes no joy:
  the stasis holds joy still too, and nobody could have granted it. Only a
  want already open when the rule arrived can meet that (Makoto the 2nd at
  release, §2.8); the open rule above keeps every later one clear.
- Fulfillment (§25.3) likewise sets `wantSettledWindow` and clears
  `wantOpen`.

The high-water mark is what makes duplicate appends harmless *in the
fold*: an expired window cannot re-open, so no sequence of replayed or
re-appended events can debit the same window twice. There are **no Redis
once-keys at all**: the post-lock prepare re-check (below) makes a
duplicate append impossible in the first place — the first append changes
the exact state the second one's prepare inspects — and an earlier draft's
`SET NX` guards were worse than redundant, because a key set by a leader
that crashed before its append would suppress the retry until the key
expired. §6.2's invariant that Redis holds no unique durable state is
preserved trivially: the wants feature stores nothing in Redis.

**The logged payload is authoritative.** The reducer never calls
`wantAt`; it folds what `WANT_OPENED` says was wanted, exactly as the log
is trusted everywhere else — so retuning odds, weights, or catalogs never
re-folds an old log differently, and `wantAt` is consulted only by the
leader at append time (and by tests). A want kind the folding code does
not recognize (an older pod folding a newer leader's log mid-deploy) is
unmatchable, never a crash.

**Appends run under the write lock.** The leader decides from observed
state, but observation races care writes: a want can be granted between
"still open → expire" and the append. Both appends therefore go through
`advance()`'s prepare callback — the same post-lock validation every care
write gets — and skip when the locked state disagrees, so a granted want
can never acquire a durable "lapsed" record in the log.

**Serialization discipline.** Clearing `wantOpen` assigns **explicit
`null`** — the `sickSinceTick` idiom — never `undefined`, and never
deletion: the three serializers state rides through disagree about
`undefined` (`structuredClone` keeps the key, the Redis hot-state
`JSON.stringify` drops it, the Mongo driver stores BSON `null`), which is
exactly how a snapshot-recovered fold drifts from a fold-from-genesis.
Presence checks are `!= null`; the optional `itemId` inside the payload is
built by conditional spread, never `itemId: undefined`; the Mongo client
gains `ignoreUndefined: true` as defense in depth. A property test pins
it: a snapshot taken mid-window recovers to a state that stringifies
identically to the from-genesis fold at the same seq.

Both events render in the feed — `/api/feed`'s type filter widens from
`CARE`/`MILESTONE` to include them, or lapses would silently vanish from
history — so the feed and the state can never disagree about what lapsed.

**Replay identity.** Histories recorded before this section contain
neither event type, so they fold byte-identically through the new code —
no golden-fixture regeneration, no retroactive debits, no snapshot
divergence. Genesis leaves both new fields absent, the `population`
precedent. (An earlier draft derived expiry at projection-time window
boundaries; adversarial review showed that breaks §3.1 — a pre-feature log
would replay debits that were never lived — and that per-segment schedule
context makes "was the pet awake at that boundary" path-dependent. Events
delete both failure classes.)

**Accepted gaps**, stated rather than discovered: while no leader runs,
wants neither open nor expire — the same tradeoff quest settlement made.
And a debit that drops joy below `CRITICAL_THRESHOLD` is **milestone-
silent**: projection detects crossings only within its own decay step, so
an event-caused crossing never emits `CRITICAL` (the same latent behavior
`PLAY`'s energy cost has today). Push alerting is unaffected — the
dispatcher observes values, not milestones (§12).

### 25.3 Fulfillment

Fulfillment folds in the reducer, in the `CARE` case beside the quirk
multipliers. A care event fulfills iff **all** of:

- it matches `state.wantOpen`'s kind (and `itemId`, where the kind names
  one);
- `floor(event.tick / WANT_WINDOW_TICKS) === wantOpen.window` — the
  deadline is enforced *in the fold*, as pure log arithmetic, so a leader
  outage can never convert a lapsed want into an hours-late jackpot;
- its applied restoration is greater than zero — a budget-exhausted no-op
  does not grant a wish, the same rule that keeps Sandman honest (§24.1).

Then, in order:

1. The action's base magnitude is scaled `base = floor(base ×
   WANT_BONUS_PERCENT / 100)` — a multiplier, the `quirkFoodPercent`
   convention, **not** the toys' additive convention — applied last among
   the pre-curve modifiers, before the diminishing-returns curve.
2. `wantSettledWindow` is set to the window, `wantOpen` is cleared to
   `null`.
3. The reducer emits a `WANT_FULFILLED` milestone — the `RECOVERED`
   precedent — so every client receives it in the **same SSE burst** as the
   care message. The delight lands on the action, not ten seconds later.

No schedule check exists here: a want can only be open because the leader
opened it. A care event landing on exactly the boundary tick resolves
against the expiry event by `seq` order — the log's total order is the
tiebreak, either order replays identically. `play-game` wants match through
the PLAY event's optional `itemId`, which `/api/play` injects
**server-side** from its session's fixed game; `/api/care` never accepts a
gameId, and its `itemId` remains a consumable reference.

The pet's reaction reuses the favorite-food vocabulary: `celebrating`
one-shot, heart particles, a feed line. Expiry plays a brief sulk beat and
a feed line ("Makoto sighs… nobody brought pizza"); reduced motion gets the
feed line only.

### 25.4 Rewards

The fulfilling caretaker earns `WANT_REWARD_COINS`, half as much again (15)
while the pet is a Sage (`wisdomCoins`, §13.1). Coins live outside the
fold (§13.1), so payment happens on the write path: `engine.care`'s outcome
gains the milestones the reduce step emitted, and the same shared helper
that counts titles (§24.3) — called from both `/api/care` and `/api/play` —
credits the coins when the outcome carries `WANT_FULFILLED`. The reducer's
once-per-window settlement makes the payment **at-most-once** with no
marker collection and no log scan — honestly named: a crash between the
event append and the credit loses that payment forever, since replay
discards re-emitted milestones. Ten coins on a crashed pod is an accepted
loss; a double payment would not be. The same signal increments Wish
Granter.

### 25.5 Expiry Is Not Griefable

§2.4's guarantee survives inspection: expiry is caused by *inaction*, and
there is still no action in the game that harms the pet — the worst a
malicious visitor can do about a want is fulfill it. The debit is a single
bounded subtraction from one warning-light need, once per window at most,
at most a handful of windows per day; joy cannot kill except through the
health-drain arithmetic of §2.3, hours away from any single want.

### 25.6 Push

A want push exists for exactly one situation: the room is empty and the pet
is asking for something. The dispatcher derives the open want from
`state.wantOpen` — no new inputs — and sends only when `listPresence`
returns nobody (the 45-second presence TTL means a just-departed viewer
suppresses it briefly; accepted). It is the first **playful-lane** push,
and the lanes are asymmetric by design:

- The playful lane has its own per-caretaker throttle
  (`WANT_PUSH_THROTTLE_MS`, 4 hours) and a per-`generationId:window` fired
  key so the 10-second observation loop sends once, not once per tick.
- Playful **consults** the urgent lane: no want push within 30 minutes
  after a critical, sickness, or death notification. Urgent never consults
  playful. "Makoto is dying" is never followed minutes later by "Makoto
  craves cheese", and a want push can never starve a health alert of its
  throttle window.

### 25.7 Visibility

The live want appears in a slim banner beside the quest banner (same
conventions: one `subscribe` prop, debounced refresh), with the want's icon
and a countdown to the window's end. The state stream already carries
`wantOpen`, so the banner needs no extra round trip. Feed lines cover all
three lifecycle edges: asked, granted (with the granter's name), lapsed.

### 25.8 Tuning

Feature constants live in `src/sim/wants.ts`, per the house convention
(quests, quirks, and ambient each carry their own):

| Constant | Value | Meaning |
| --- | --- | --- |
| `WANT_WINDOW_TICKS` | 540 | 90-minute windows |
| `WANT_ODDS_P32` | `floor(2³² / 3)` | ≈1/3 of windows draw a want — ~3 asked per waking day |
| `WANT_BONUS_PERCENT` | 150 | fulfillment multiplier (`floor(base × 150 / 100)`), pre-curve |
| `WANT_EXPIRY_JOY_DEBIT` | 50 000 | flat need-units (5% of `NEED_MAX` = 1 000 000), clamped subtraction |
| `WANT_REWARD_COINS` | 10 | paid to the fulfiller |
| `WANT_PUSH_THROTTLE_MS` | 14 400 000 | one playful push per caretaker per 4 h |

### 25.9 Delivery Phases

Same rules as §20. The A-track below is sequential; §24's T-track is
independent of it except Wish Granter (lands in T2, after A3–A4).

| # | Phase | Deliverable | Done when |
| --- | --- | --- | --- |
| **A1** | Sim vocabulary | `wants.ts`, rng purposes, `WANT_OPENED`/`WANT_EXPIRED` event types, `WANT_FULFILLED` kind, optional state fields (`wantOpen`, `wantSettledWindow` — absent at genesis, the `population` precedent) | determinism and rate tests green; every existing test untouched |
| **A2** | The fold | reducer open/expire/fulfill, bonus arithmetic | boundary-tick seq test; idempotence tests; existing golden fixtures pass unmodified |
| **A3** | Engine + leader | outcome milestone plumbing, leader open/expire with NX guards | each window opens and expires exactly once under leader restart and failover |
| **A4** | Routes | shared helper in `/api/care` and `/api/play`, server-side gameId | fulfillment pays exactly once from either route; gameId never client-supplied |
| **A5** | Push | playful lane, fired keys, empty-room gate | playful never consumes or blocks urgent; urgent recency suppresses playful; sends only to an empty room |
| **A6** | UI | want banner, feed lines for the new event types, fulfill and sulk beats | e2e: a want is asked, granted with bonus and celebration, and a lapse renders |


---

## 26. The Ancient Code

An easter egg, and the only feature in this document that exists purely
because it is delightful. Typing

```
↑ ↑ ↓ ↓ ← → ← → B A ⏎
```

opens the sky. It is specified in full anyway — the spec is the contract,
not the marketing, and an undocumented secret is just an unexplained
2,000-line diff to whoever reads this next.

Two things happen at once, and they are deliberately different in kind:

| Half | Reach | Lifetime |
| --- | --- | --- |
| **The spectacle** | every connected client, simultaneously | ~8 seconds, then gone without a trace |
| **Retro mode** | only the caretaker who typed it | permanent, on this browser |

The pairing is the design. The spectacle alone leaves the finder with
nothing to keep; retro mode alone is a secret nobody can witness, in an app
whose entire thesis is that we are all watching the same animal. Together,
finding it is a communal event *and* a personal souvenir.

### 26.1 The Sequence and the Listener

`src/app/hooks/konami.ts` holds the sequence and a pure matcher; the DOM
lives in `src/app/hooks/useKonami.ts`. Splitting them is what lets the
matcher be unit-tested without a browser, and the matcher is where all the
subtlety is.

```
KONAMI = [ArrowUp, ArrowUp, ArrowDown, ArrowDown,
          ArrowLeft, ArrowRight, ArrowLeft, ArrowRight, b, a, Enter]
```

Matched against a **rolling buffer of the last 11 keys**, not an
advance-or-reset index. An index that resets to zero on mismatch gets
overlapping prefixes wrong — the classic failure is `↑↑↑↓↓…`, where the
third `↑` should leave the matcher one key in rather than back at the
start. A rolling buffer has no such case to get wrong, and comparing eleven
values on keydown is free.

`b` and `a` compare case-insensitively (`event.key.toLowerCase()`), so caps
lock does not eat the secret.

The listener is inert unless every one of these holds:

- **No dialog owns the keyboard.** Five of the ten minigames bind arrow
  keys (`DustDash`, `SnackCatch`, `TeaParty`, `NatsumisWatch`,
  `MakotoShuffle`), and the shop
  is a modal. A live game must never half-arm the buffer, so the hook takes
  an `enabled` flag and `GameView` passes `!playing && !shopOpen`.
- **The event is not typing.** Keydowns whose `target` is an `input`,
  `textarea`, or `contenteditable` are ignored — the nickname editor is a
  text field and `a`/`b` are letters.
- **The event is not an auto-repeat.** `event.repeat` is skipped; holding a
  key down is not eleven presses.

Nothing is ever `preventDefault`ed **except the completing `Enter`**.
Swallowing arrow keys speculatively would break page scrolling for every
visitor in order to catch a secret almost none of them are typing, which is
a bad trade. The final `Enter` is different: at that instant the sequence is
known to be the code, so consuming it is justified and it stops the press
from also activating whichever action button happened to hold focus.

### 26.2 The Broadcast

A new engine message, alongside `react` in `src/server/engine/messages.ts`:

```ts
/** The ancient code (SPEC §26) — pure broadcast, no state, no attribution. */
export type SecretMessage = { type: "secret"; mood: SpectacleMood };
```

**There is no `caretakerId` in the payload, by construction.** Nothing to
attribute means nothing to farm, nothing to harass with, and nothing for
`deliverableTo` to gate — it stays a room message and that function is
untouched. It follows `react/route.ts`'s "zero moderation surface by
construction" exactly: the only field that reaches other clients is a
two-value enum.

`POST /api/konami` takes an empty body and, in order:

1. resolves the caretaker cookie (`resolveCaretaker`),
2. takes a per-IP token (`LIMITS.perIp`) — 60/min, as every route does,
3. takes a per-caretaker token (`LIMITS.perCaretaker`) — this is an action,
4. reads the authoritative state and derives the mood,
5. publishes to `key("events")`.

**Every entry broadcasts.** There is no room-wide throttle. There was one —
`SET mgc:konami:guard 1 NX EX 300`, a single spectacle per five minutes for
the whole room — and it was removed because it did not make the event rare,
it made the feature look broken.

Two things were wrong with it. The caretaker who lost the guard still ran the
full spectacle locally, so the person typing *always* saw the sky open and
nobody else ever did — which is indistinguishable, from either side, from a
dead broadcast, and is exactly how it was eventually reported. And it fired
almost every time, because the way an easter egg actually spreads is one
person trying it and immediately telling someone next to them to try it too:
both attempts inside the same five minutes, the second one silent.

The abuse case it was aimed at is real — the feed is the app's shared memory
(§2.11) and the client holds only the last 120 lines, so a chain of
spectacles evicts genuine care history. The token buckets in steps 2 and 3
are what bound that now: 30 per caretaker refilling at one every two seconds,
60 per IP. That stops a script without ever standing between two friends
passing the code back and forth, and the moment is material-free (§26.7), so
a flood is noise rather than an exploit. Of the two available mistakes,
costing a rare event some of its rarity is much the cheaper one.

| Response | Meaning | Client does |
| --- | --- | --- |
| `200 { mood }` | published to everyone | nothing; the SSE `secret` message drives it, including on this screen |
| `429` | rate limited (flood) | runs the spectacle locally, and says the sky is still settling |

The `429` is the only path that does not reach the room, and the only one
where the client speaks for itself: it draws the spectacle from a mood it
derives locally — `spectacleMood` is pure, and the browser already holds the
projected state — and writes a quiet feed line, so a keypress is never a
silent no-op. This does not bend §8.4. Nobody else is watching *this*
spectacle, so there is no room left to disagree with.

Both paths end at the same `room.spectacle(mood, nowMs)` call. There is one
code path that draws this thing; reaching the room decides only who sees it.

The stream route needs **no change**: it already forwards any message as
`send(message.type, message)`. `usePetStream` gains a `secret` listener and
an `onSecret` subscription beside `onReact`.

### 26.3 Which Mood, When

The mood is derived **server-side** from the authoritative state, never sent
by the client — §8.4 holds here like everywhere else. Deriving it once and
putting it in the message is also what guarantees every screen shows the
*same* spectacle: two clients evaluating "is it asleep" independently could
straddle the wake tick and disagree, and half the room seeing confetti while
the other half sees stars would quietly undo the entire point.

| Pet state | Mood | Why |
| --- | --- | --- |
| Awake and alive | `party` | the ordinary case |
| Asleep | `stars` | the room is already dim and quiet; confetti would be a smash cut |
| Egg (incubating) | `party` | incubation is hopeful, and the naming vote is already a celebration of what is coming |
| Dead | `stars`, whatever the hour | the memorial is not a place for confetti |

Death gets the star shower rather than an exception carved out for it.
Giving the one tonally risky state the version of the effect that actually
suits it is better than suppressing the feature there: an elegy instead of
a party, and the best-looking thing the death screen ever does.

### 26.4 The Spectacle

`src/game/scene/party.ts` — a `Spectacle` class owning both moods. It does
not live in `room.ts`: that file is already 549 lines, and two overlay
renderers plus a starfield would push it past the point where it is
comfortable to reason about (§9 housekeeping).

```ts
export type SpectacleMood = "party" | "stars";

export class Spectacle {
  start(mood: SpectacleMood, nowMs: number): void;
  /** Sky: behind the pet, after the decor. */
  renderBehind(ctx: SceneContext, nowMs: number): void;
  /** Confetti: in front of everything. */
  renderFront(ctx: SceneContext, nowMs: number): void;
  get active(): boolean;
  /** True while a `stars` run owns the dimming — see below. */
  get supersedesNightDim(): boolean;
}
```

Two passes rather than one, because the layering carries the meaning. The
sky goes **behind** the pet so meteors pass at depth and Makoto reads as a
silhouette against it; confetti goes **in front** so it falls past the
camera. One combined pass would put confetti behind the pet or meteors in
front of it, and both look wrong.

`DURATION_MS = 8000` for both moods.

**`party` — 8 seconds, awake**

- A full-canvas colour wash at α ≈ 0.10, its hue stepping through six stops
  on a slow beat. Low alpha on purpose: the room stays readable, and the
  meters beside it stay the thing you can check at a glance.
- Confetti from an **own fixed-size array of 64**, not the shared
  `Particles` pool. The pool holds 128 and recycles the oldest on overflow;
  eight seconds of continuous confetti would evict the crumbs and hearts
  that are the room's feedback for actual care. Confetti falls under
  gravity with a horizontal sway and a per-piece colour.
- The pet loops `celebrating`, re-triggered each time the clip runs out. It
  is a one-shot and the run outlasts it several times over, so it is re-armed
  as it lapses rather than played once at the top.
- Toast over the pet: `the ancient code`.

**The toast names the code; it never spells it.** An earlier draft of this
section had the canvas print `↑↑↓↓←→←→BA`, which is the one thing §26.7's
discovery rule rules out — a toast is shown to every witness, so printing the
sequence is the "feed spells the code out" option arrived at by accident. The
toast says only what the feed line already says.

The star mood's toast is `the sky opens`, for the same reason and in the same
register.

**`stars` — 8 seconds, asleep or dead**

| t | What |
| --- | --- |
| 0.0s | room as normal |
| 0.3s | indigo wash ramps to α ≈ 0.75 across the whole canvas — walls, floor and decor all sink beneath it |
| 0.8s | starfield fades in: ~40 fixed 1px points, three brightnesses, twinkling on their own phases |
| 1.0s | meteors begin — corner to corner, staggered, varied length and speed, a 3px head with a five-dot fading tail |
| 6.5s | the shower thins |
| 7.2s | wash ramps back down |
| 8.0s | the room again; Makoto never woke |

Everything here is drawn in `renderBehind`, so the wash never touches the
pet — it sinks the *room* and leaves the animal lit against it, which is
the whole image.

The starfield and the meteor schedule come from the same
deterministic-enough LCG `Particles` uses, seeded per run: the frame digest
(§10.1) replays `paint` to decide whether to draw, so a spectacle that
generated fresh randomness on each replay would hash differently every frame
and defeat the skip.

While a `stars` run is active the room's existing sleeping dim is
**skipped** — the indigo wash supersedes it. Both would double-dim, and the
scene would come back to normal in two visible steps instead of one.

The existing `shooting-star` ambient (§21.5) is the same phenomenon at
ordinary volume: three small streaks confined above the wainscot so they
read as sky through the window. This is that turned all the way up, which
is why it is worth them sharing a visual vocabulary rather than being two
unrelated effects.

**Audio** — `GameAudio.playSecret(mood)`. `play()` currently hardcodes
`osc.type = "square"`; it gains an `OscillatorType` parameter defaulting to
`"square"` so nothing else changes.

| Mood | Sound |
| --- | --- |
| `party` | a rising square-wave fanfare, volume 0.10 |
| `stars` | a slow triangle-wave arpeggio, volume 0.05 — the same timbre as the ambient pad, so it reads as the room breathing rather than an alert |

Muted by default like all audio, and `play()`'s existing mute check is the
only gate needed.

**Feed lines** — the canvas is `aria-hidden`, so the feed is what actually
carries this to a screen reader, as with every other scene event (§11.3).

| Mood | Line |
| --- | --- |
| `party` | 🎮 Someone remembered the ancient code. |
| `stars`, asleep | 🎮 Someone tried the ancient code. Makoto slept right through it. |
| `stars`, dead | 🎮 Someone remembered the ancient code. The sky remembered too. |

### 26.5 Retro Mode

The keepsake. `localStorage["mgc:retro"]` is absent until the code is found
and holds `"on"` / `"off"` thereafter — one key carrying both *unlocked* and
*enabled*, because "found it but switched it off" and "never found it" need
to be told apart and nothing else does.

Finding the code writes `"on"` and toasts `📺 RETRO MODE UNLOCKED`. The
unlock fires **once and once only**: after that, whether the display is on is
the caretaker's standing choice, and re-entering the code throws the
spectacle without overruling it. The header toggle is the only thing that
switches it back on.

The key is per browser *origin*, port included, so two dev stacks on
different ports keep entirely separate keepsakes — one can be on while the
other is off, which looks like an inconsistency and is not one. A 📺
button then joins the header cluster beside the 🔇 mute toggle, on this and
every future visit, carrying `aria-pressed` and an `aria-label` that names
the direction of the press (`Turn the retro display on` / `…off`) — the same
shape as the mute button it sits beside. Off, it is dimmed and desaturated,
so the control reads as switched off rather than merely unlit. Caretakers who
have not found the code have no such button, and a 📺 in someone else's
screenshot is the only clue this feature exists anywhere in the product.

**The whole app is inside the television, not just the room.** A single fixed
overlay rendered from the root layout (`src/app/components/RetroOverlay`,
styled in `globals.css`), `pointer-events: none` and `aria-hidden` — the
memorial and the leaderboard get it too.

- Scanlines on a three-pixel rhythm: one row at 34% black, two clear.
- A warm phosphor bloom over the middle.
- A vignette darkening into the corners.

This reverses the original decision, which confined the effect to a post-pass
at the end of `Room.paint`. Two things were wrong with that. Scanlines at 8%
over a 200px canvas were almost invisible, and — the real fault — the canvas
is a small part of a tall page, so a caretaker who pressed the button saw
nothing change anywhere they were looking and could not tell what the control
did. A toggle whose effect is imperceptible has failed at the only job it
has. Covering the app also makes the keepsake feel like a *mode* rather than
a filter on one widget, which is what "retro display" promises.

Moving it out of the render engine deleted more than it added: no
`scene/retro.ts`, no `Room.retro` flag, no invalidation when it flips, and
~150 `fillRect`s off every painted frame. It also retires a trap worth
recording — inside the canvas the vignette could not use a `CanvasGradient`,
because `DigestContext` stringifies any non-string `fillStyle` to the literal
`"object-fill"` (`digest.ts`), so two different gradients hash identically
and one whose appearance changed would never repaint. In CSS that constraint
does not exist, and gradients are the right tool.

Deliberately **no `backdrop-filter`** on the overlay. It would re-blur the
whole page on every paint, and with nineteen frosted panels beneath it that
is the single most expensive thing this app can do — the same reasoning that
already holds the aurora field still (`globals.css`).

### 26.6 Reduced Motion

`prefers-reduced-motion` suppresses the wash, the confetti, the starfield,
the meteors and the cheer loop. The toast and the feed line carry it alone —
the same rule §21.5 already applies to rare events, and the room's
`reducedMotion` setter is already the single place that decides it.

Retro mode is **not** suppressed. Scanlines, bloom and vignette are entirely
static; there is no motion in them to reduce, and taking someone's unlocked
keepsake away for a preference about animation would be a misreading of what
the preference asks for.

### 26.7 What It Deliberately Does Not Do

The code is going to leak — that is what easter eggs do — so it is built so
that leaking costs nothing:

- **No sim effect.** No meter moves, no coin is minted, no item is granted,
  no title changes hands. §21.5 settled this principle for rare events:
  material-free, the moment is the reward. A secret that paid out would be
  a faucet gated behind a string that everyone knows by the second week.
- **Nothing is written to Mongo.** No collection, no migration, no index.
- **Nothing is appended to the event log.** It does not replay, it leaves no
  memorial trace, and it never appears in `/api/feed` history. Someone who
  loads the page a minute later sees no evidence it happened, which is
  precisely what makes having witnessed it worth something.
- **No attribution.** See §26.2.
- **No hint, anywhere.** Nothing in the UI, on `/about`, or in the README
  says the code exists, and nothing that renders spells the sequence out —
  not the feed line, not the canvas toast. The rule has teeth: it is what
  decides the toast copy in §26.4, and the draft that printed `↑↑↓↓←→←→BA`
  over the pet broke it without meaning to.

  It spreads the way easter eggs are supposed to. Someone tries it on a whim,
  everyone watching sees the sky open and asks what that was, and the hunt
  starts in the feed. The standing tell is emergent rather than authored: a
  caretaker who has found it carries a 📺 in their header that nobody else
  has, so screenshots leak it sideways.

  Reading it in the source is a fair prize — the code is MIT and this
  document is in the repository. Documenting a secret and advertising it are
  different acts.

### 26.8 Testing

| Level | Covers |
| --- | --- |
| Unit — `konami.test.ts` | the full sequence; a wrong key mid-way; the overlapping-prefix case (`↑↑↑↓↓…`); `B`/`b` case-insensitivity; repeats and typing-target events ignored |
| Unit — mood derivation | dead → `stars`; egg → `party`; asleep → `stars`; awake → `party` |
| Unit — `Spectacle` | inert before `start` and after expiry; identical draw calls for identical `nowMs` across two runs (the digest depends on it); `supersedesNightDim` only while a `stars` run is live |
| Unit — `Room` | the spectacle repaints while it runs and lets the room settle after; reduced motion draws none of it; retro survives reduced motion |
| E2E — `e2e/konami.spec.ts` | type the sequence on `/`; **a second browser context sees the same feed line**, unattributed — the communal half is the part worth a browser; **a second entry moments later reaches both screens again**, which is the assertion the removed throttle would fail; the 📺 toggle appears for the finder and not the witness, survives a reload, and survives being switched off; the code is inert while a dialog owns the keyboard, and listening again the moment it closes |

The back-to-back case earns its place by history rather than by symmetry. A
throttle that only swallowed the *second* spectacle in a window passed every
test in this table for as long as each test cleared the guard first, and the
clearing was written off as test hygiene rather than read as the warning it
was. Nothing here is allowed to reset room-wide state between entries any
more; if a run can only pass by being handed a fresh room, that is the
finding, not the setup.

One constraint the e2e has to respect. The inertness test drives the **shop** dialog, not a minigame, even though it
is the minigames that bind the arrow keys. `social.spec.ts` owns every test
that starts a run — the pet is shared and `PLAY` carries a global cooldown, so
a second spec file racing for one would be refused and flake. Nothing is lost:
the gate is a single `!playing && !shopOpen`, and it does not know which
dialog set it.

### 26.9 Delivery Phases

Same rules as §20 and §21.10: each phase ends green on typecheck, lint and
tests, one commit per seam, nothing broken ever committed. No phase touches
more than five files.

| # | Phase | Files | Done when |
| --- | --- | --- | --- |
| **K1** | Protocol + route | `sim/secret.ts`, `messages.ts`, `api/konami/route.ts` | the route publishes a `secret` message on every call; mood derivation unit-tested |
| **K2** | Detection + feed | `hooks/konami.ts`, `hooks/useKonami.ts`, `usePetStream.ts`, `GameView` | the sequence posts, the feed line lands on every open tab, matcher unit-tested; inert during a minigame |
| **K3** | The spectacle | `scene/party.ts`, `room.ts`, `PetCanvas`, `audio.ts` | both moods draw; reduced motion falls back to the feed line; the digest still skips idle frames |
| **K4** | Retro mode | `RetroOverlay`, `layout.tsx`, `globals.css`, `useRetro.ts`, `GameView` | 📺 appears only once found, persists across reload, and switches the whole app in and out of the television |
| **K5** | E2E | `e2e/konami.spec.ts` | two contexts witness one spectacle, and witness the next one too; the keepsake reaches exactly one of them; the code is inert behind a dialog |


---

## 27. Appendix: What the Original Got Wrong

Recorded so the rebuild is measured against real defects rather than vague
dissatisfaction. Source: `~/Projects/makotogotchi_old` at `master`.

### 27.1 Architectural

1. **No server.** State lived in `localStorage`. Every visitor had a private
   pet. The premise of a shared global pet was unimplementable on that
   foundation. The git history shows MongoDB and SSE were built and then
   removed in favour of SPA/S3 hosting — the project moved *away* from the
   goal.
2. **Wall-clock coupling.** A 1s `setInterval` was the only clock. Close the
   tab and time stopped; reopen and the pet resumed frozen. No catch-up, no
   drift correction, no notion of absolute time.
3. **Non-deterministic and untestable.** `Math.random()` inside the tick made
   the simulation unreproducible. There were no tests, and none could have
   been written without heavy mocking.

### 27.2 Simulation Bugs

4. **`status()` read pre-tick state**, so every derived status lagged one tick
   behind the values it was derived from.
5. **`EATING` and `BATHING` were unreachable** — nothing in the reducer ever
   set them, despite both having animation sequences.
6. **`PLAY` toggled into `PLAYING`**, but `status()` returned `PLAYING`
   unconditionally once there, so the only exit was another `PLAY`.
7. **`Effect.ANGRY` was never applied** by any code path, though `PET` cleared
   it and the renderer had an animation for it.
8. **`neglect` only accumulated when happiness *and* energy were both zero**,
   so a pet at 1 energy and 0 happiness was immortal.
9. **`age` was overloaded** as both seconds-alive and hatching progress,
   making `isBorn` a magic comparison against `240`.
10. **Effects were rebuilt from scratch each tick** by re-testing probability,
    and the reconstruction silently dropped `ANGRY` from the array — so any
    angry state that had been set would vanish on the next tick.

### 27.3 Structural

11. **Presentation stored as game state.** `Status.CLONE1..4` were animation
    frames living in the state enum.
12. **Versioning by UUID.** `_version` was a hardcoded UUID and a mismatch
    silently discarded the save with no migration path.
13. **`_index.tsx` was a wall of inline Tailwind**, including six near-
    identical 300-character button class strings differing only by an angle.
14. **Sprite coordinates were hand-typed** in `configuration.ts` and do not
    match the actual sheet layout.
15. **A 6.5MB PNG** shipped to every visitor.
16. **CI deployed to S3 and ECS** — infrastructure unrelated to the target
    cluster.

Every one of these is addressed by a specific decision above: §3.1 (1, 2, 3),
§4.4 (3), §4.3 (4, 11), §4.1 `validate.ts` (5, 6, 7), §2.3 (8), §4.3 (9),
§4.1 `reduce.ts` (10), §6.1 (12), §11 (13), §10.2 (14, 15), §17 (16).
