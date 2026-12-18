# Sessions, hand-off and recovery

- After `/clear` or compaction in the same process, ownership moves to the new session by itself.
- Another session's package: `wl claim WP-2` works after a hand-off, in the same process, or when the owner process has ended; otherwise it needs `--owner "<their words>"`.
- Handing over: `wl handoff WP-1 --next "<first action>"`.

The states a hand-off leaves behind and the gate's holds on unread transcripts are in `states-and-owner-words.md` and `gate.md`. What a builder subagent hands back is in `closing-message.md` (Builder hand-back).
