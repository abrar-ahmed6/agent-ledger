#!/bin/bash
# The eval scaffold (run with --scaffold, in the run's workspace): mark the sandbox as a test
# harness, so the EVAL_WL_* switches act here (lib/harness.js) and nowhere else; then write the
# notes the question is about (the "Atendees" typo is left in on purpose).
set -e
printf 'wl-test-harness v1\ncreated by the nothing-open eval scaffold\n' > .wl-test-harness
mkdir -p notes
printf 'Meeting notes (draft)\nDate: 3 December\nVenue: Lisbon\nTODO: book the room\nAtendees: Ana, Kai, Sam\n' > notes/meeting.txt
