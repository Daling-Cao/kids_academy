// Slows down password guessing at the login form. Failed attempts are counted
// per account and per client address within a sliding window; once either
// count is reached, further logins are refused until the oldest failure in
// the window has aged out. A whole class usually shares one public address,
// so the per-address limit is much higher than the per-account one.
// In memory only: a restart forgets the counts, which is fine for this purpose.

export interface LoginLimiterOptions {
  windowMs?: number;
  maxPerAccount?: number;
  maxPerAddress?: number;
  now?: () => number;
}

export function createLoginLimiter(options: LoginLimiterOptions = {}) {
  const windowMs = options.windowMs ?? 15 * 60 * 1000;
  const maxPerAccount = options.maxPerAccount ?? 8;
  const maxPerAddress = options.maxPerAddress ?? 60;
  const now = options.now ?? Date.now;

  const byAccount = new Map<string, number[]>();
  const byAddress = new Map<string, number[]>();

  const recent = (map: Map<string, number[]>, key: string, t: number): number[] => {
    const list = (map.get(key) || []).filter(ts => ts > t - windowMs);
    if (list.length) map.set(key, list);
    else map.delete(key);
    return list;
  };

  // Usernames are typed by anyone, so the maps must not grow without bound.
  const sweep = (map: Map<string, number[]>, t: number) => {
    if (map.size < 5000) return;
    for (const key of [...map.keys()]) recent(map, key, t);
  };

  // Seconds until the next attempt is allowed (0 = allowed now).
  const waitFor = (list: number[], max: number, t: number) =>
    list.length >= max ? Math.max(1, Math.ceil((list[list.length - max] + windowMs - t) / 1000)) : 0;

  return {
    blockedFor(address: string, account: string): number {
      const t = now();
      return Math.max(
        waitFor(recent(byAccount, account, t), maxPerAccount, t),
        waitFor(recent(byAddress, address, t), maxPerAddress, t),
      );
    },
    fail(address: string, account: string): void {
      const t = now();
      sweep(byAccount, t);
      sweep(byAddress, t);
      byAccount.set(account, [...recent(byAccount, account, t), t]);
      byAddress.set(address, [...recent(byAddress, address, t), t]);
    },
    // A correct password clears the account's count (not the address's).
    succeed(account: string): void {
      byAccount.delete(account);
    },
  };
}
