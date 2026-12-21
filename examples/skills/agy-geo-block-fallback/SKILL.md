---
name: agy-geo-block-fallback
description: Use when a Gemini-pool CLI (agy) answers FAILED_PRECONDITION "User location is not supported" (code 400) or every model call fails the same way at the start of a task.
---

## Recognize it

The error is `FAILED_PRECONDITION "User location is not supported"` with code `400`, or
every model call of a task dies with it immediately.

## Rules

- Confirm the failure with a one-word `PONG` probe before diagnosing anything else.
- This failure is not retryable. Never loop on it: retrying burns quota and changes nothing.
- Fall back to the same-machine judge instead of a cross-family one: run
  `pi -p --no-session --no-tools --model zai/glm-5.4` with the verbatim diff, and state
  the same-machine caveat in the handoff.
- Likely cause: the VPN tunnel is down while its app or browser extension still runs,
  so traffic leaves through the plain interface (such as en0) and the public IP shows
  the blocked region. Reconnecting it is the user's action, not the agent's — say so
  instead of poking at it.
- Once a `PONG` probe succeeds again, offer to re-run the cross-family judge on the
  merged diff so the review regains its independence.
