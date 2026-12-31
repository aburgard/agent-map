# Agent map

A pane beside the Claude Code chat: a live map of the work, with the agents working on the task in the same pane.

**It is a modified copy of lot-map 0.14.1 by Aleksei Volodin, https://github.com/alexeyw/lot-map (MIT, see LICENSE).**
Changed: renamed (`/agent-map`), and the pane also lists agents with their status, context use, a Transcript button and their
reports and hand-offs. That text is kept in the session's state only. It makes no network requests. lot-map's own principles
and surface checks are its author's and were not carried over. This copy does not receive lot-map's updates.

## Install

```bash
claude plugin marketplace add aburgard/agent-map
claude plugin install agent-map@agent-map
```

Then start a new session, or type `/reload-plugins`, and open it with `/agent-map`. If you have lot-map installed, turn it off
(`claude plugin disable lot-map@lot-map`) so you do not get two maps.
