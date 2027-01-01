/**
 * Poll a condition until it becomes truthy or `timeoutMs` elapses.
 * Replaces fixed wall-clock sleeps in tests with deterministic condition waits.
 */
export async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await predicate();
      if (value) return value;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      const detail = lastError ? `: ${lastError.message || lastError}` : '';
      throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms${detail}`);
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
