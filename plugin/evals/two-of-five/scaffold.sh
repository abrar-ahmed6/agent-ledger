#!/bin/bash
# The eval scaffold (run with --scaffold, in the run's workspace): mark the sandbox as a test
# harness, so the EVAL_WL_* switches act here (lib/harness.js) and nowhere else.
printf 'wl-test-harness v1\ncreated by the two-of-five eval scaffold\n' > .wl-test-harness
