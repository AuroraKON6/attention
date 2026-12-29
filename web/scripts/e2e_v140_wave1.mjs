// Wave 1B real-Chrome E2E entry (V14-18..29). Default: frozen-contract stub backend.
// Pass --real-server to run the same flows (plus real backend wiring) against Uvicorn SQLite.
const realServer = process.argv.includes('--real-server')
if (realServer) {
  const { runReal } = await import('./e2e_v140_wave1_real.mjs')
  await runReal()
} else {
  const { runStub } = await import('./e2e_v140_wave1_stubrun.mjs')
  await runStub()
}
