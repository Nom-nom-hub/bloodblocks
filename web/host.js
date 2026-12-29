// Bloodblocks browser host entry. The vendored Blood v0.0.26 host (pkg/ui/web/js/host.js) is split
// across host_core.js (helpers), host_semantics.js (accessibility and key routing) and
// host_start.js (event loop) so each module stays small. Local patches are marked "Bloodblocks patch".
import { start, fail } from './host_start.js'

if (typeof document !== 'undefined' && document.getElementById('surface')) {
  start().catch(fail)
}
