# pi-goal

`pi-goal` is a small Pi extension for tracking one durable goal per session
branch. It stores goal updates in the session log, so the goal follows resume,
fork, and compaction. Tested with Pi 1.3.0. Use Node.js 22.19 or later.

## Install

Install directly from GitHub.

```sh
pi install git:github.com/pattarapongsinpat/pi-goal
```

For a local copy, run this from the directory containing the extension folder.

```sh
pi install ./pi-goal
```

Restart Pi and try `/goal Fix the failing parser tests and verify the full suite`.

## Use

```text
/goal <task>                 Create a goal from the task and start it
/goal                        Show the goal and its status
/goal pause                  Stop automatic continuation
/goal resume                 Resume a paused or blocked goal
/goal resume <instruction>   Resume with a next-step instruction
/goal clear                  Remove the goal
```

An active goal queues one hidden continuation at a time. It continues until the
agent marks it complete or blocked, or you pause it. When you enter a replacement task, Pi asks for confirmation
before pausing the existing goal and drafting the new one.

Repeated work triggers a corrective note, and a reply that repeats the same
text is stopped with a note. These guards do not pause the goal. If it keeps
making no progress, run `/goal pause` to stop future continuation calls.

## Model usage and background work

`pi-goal` has no separate fee or usage meter. Each automatic continuation is a
normal model request and counts toward your configured provider's usage and
costs. An active goal can keep making requests until it is complete, blocked,
or paused.

The extension can wait for background work announced on
`pi-background:jobs` with `{ source, count }` updates. It emits `pi-goal:row`
after refreshing its status row so another extension can keep its own row below
the goal row. Both events are optional integration points.

## Development

This extension uses only Node.js built-ins. To check syntax and run the tests, use

```sh
npm run verify
```
