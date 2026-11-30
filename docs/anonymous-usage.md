# Anonymous usage count

Flightpath records everything on your own machine, and your recordings never leave it. Once a day, though, Flightpath sends us one small anonymous count, so we can see that Flightpath is being used, and on which platforms and versions. Without it we are guessing: a download or a copy of the repository does not tell us whether anyone runs Flightpath at all.

This page lists exactly what is sent, what is never sent, where it goes, and how long it is kept.

## What is sent

One request a day at most, holding these fields and no others:

| Field                 | What it is                                             | Example        |
| --------------------- | ------------------------------------------------------ | -------------- |
| `install_id`          | A random ID made on first run, kept in the data folder | `9f1c2e44-...` |
| `day`                 | The day, in UTC                                        | `2026-11-29`   |
| `flightpath_version`  | The Flightpath version                                 | `1.2.0`        |
| `claude_code_version` | The Claude Code version Flightpath last recorded       | `2.1.332`      |
| `os`                  | The operating system                                   | `darwin`       |
| `chip`                | The processor type                                     | `arm64`        |

The install ID is random. It is not derived from your machine, your user account, or anything else about you, and it is stored only in Flightpath's data folder. If you delete that folder, the next run makes a new one.

## What is never sent

- File names or paths
- Code, prompts, or anything from a session
- Project names
- Usernames or account details
- Anything Flightpath records

## Where it goes, and how long it is kept

The count goes to a small collector we run. When it arrives, the collector works out the country from the request and keeps the country. Your IP address is never stored and never written to a log; it is used to find the country and then thrown away.

A day's row (install ID, day, versions, OS, chip, country) is kept for 13 months, so we can compare a month with the same month a year earlier, and then deleted.

## How it behaves

- It is sent in the background by the daemon, at most once a day.
- It waits for nothing: recording, the view, and the commands never wait on it.
- It gives up after two seconds. If it fails (you are offline, or a company network blocks it), nothing is shown, nothing changes, and it is not retried until the next day.
- It adds no token cost. It never touches Claude's context.

## There is no off switch

The count is on by default, and Flightpath does not offer a way to turn it off. We know some people will not like that, so here is the reasoning plainly: the count carries nothing about you or your work, only that an install exists, and a count with holes in it cannot tell us the one thing it is for, whether Flightpath is actually being used. If that is a reason for you not to use Flightpath, we understand, and this page exists so you can decide with the full picture.
