# Sanitized offline fixtures

These pages are synthetic reproductions of page semantics observed in the supplied local recording/HAR material. They contain no copied request payloads, cookies, tokens, session identifiers, hidden fields, personal data, appointment numbers, or live slot identifiers.

- `asturias/`: deterministic success-path semantics.
- `barcelona/no-slots.html`: deterministic no-availability semantics.
- `network/connection-failure.json`: explicit proxy-transport failure evidence.

The fixtures are for offline tests only and must never be replayed as live HTTP requests.
