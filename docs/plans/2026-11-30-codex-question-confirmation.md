# Keep Codex question delivery and confirmation separate

- **Scope.** Update the async Codex question path in core, host and Desktop Chat. Keep the existing exact editor, PTY and transcript identity checks. Do not change other question providers or the normal end-of-turn expiry.
- **Acceptance.** When the verified editor opens after 1.5 s, the same click sends one answer. Once the host writes the final key, the Chat card shows that it is awaiting Codex and cannot send again, including after remount. An exact native reply settles the card even when late or recorded after turn closure. If the host did not send, Chat says so and offers Terminal.
- **Verification.** Red/green tests in `codex-follow-up.test.ts`, `feed-service.test.ts`, `apply-codex.test.ts` and `cards.test.tsx`. Exercise both delays in Electron with one click, count exact native receipts, and verify package builds.
