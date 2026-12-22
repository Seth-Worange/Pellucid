// Local changes skip idle delays. Failures, including Retry-After, never do.
export function syncSchedule(random = Math.random) {
  let idle = 0, failures = 0, next = 0, previous = 0;
  const delay = (ms:number) => Math.round(ms * (1 + random() * 0.15));
  return {
    reset() { idle = failures = next = previous = 0; },
    due(now:number, dirty:(includeProgress:boolean)=>boolean) {
      // Coalesce scrolling into the next regular pull; content changes can
      // still wake a long idle interval. Manual sync bypasses this timer.
      const elapsed=now-previous;
      return now>=next || (!failures && (idle>0 || elapsed>=10_000) && dirty(elapsed>=30_000));
    },
    wake(now:number) {
      if (failures || now - previous < 30_000) return false;
      idle = 0;
      return true;
    },
    success(now:number, active:boolean) {
      previous = now;
      failures = 0;
      idle = active ? 0 : Math.min(idle+1,5);
      next = now + delay(Math.min(600_000, 30_000 * 2**idle));
    },
    fail(now:number, retryAt = 0, minimum = 0) {
      previous = now;
      failures = Math.min(failures+1,7);
      next = Math.max(retryAt,now + delay(Math.max(minimum,Math.min(300_000,5_000 * 2**failures))));
    },
  };
}
