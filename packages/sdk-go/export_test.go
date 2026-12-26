package webhookscc

import "time"

// SetShareStopGrace changes how long Stop waits for whk before it signals it.
// Call it before any test runs: running shares read it.
func SetShareStopGrace(grace time.Duration) { shareStopGrace = grace }
