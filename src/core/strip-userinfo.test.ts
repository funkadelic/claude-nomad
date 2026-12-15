import { describe, expect, it } from 'vitest';

import { stripUserinfo } from './strip-userinfo.ts';

describe('stripUserinfo', () => {
  it('removes user:password and bare user from scheme URLs', () => {
    expect(stripUserinfo('https://me:s3cret@host/x.git')).toBe('https://host/x.git');
    expect(stripUserinfo('ssh://git@host/x.git')).toBe('ssh://host/x.git');
    expect(stripUserinfo("unable to access 'https://me:s3cret@host/x.git/': 403")).toBe(
      "unable to access 'https://host/x.git/': 403",
    );
  });

  it('strips a password that contains a raw @ or /', () => {
    expect(stripUserinfo("access 'https://user:pa/ss@host/x.git/': bad")).toBe(
      "access 'https://host/x.git/': bad",
    );
    expect(stripUserinfo('https://user:p@ss@host/x.git')).toBe('https://host/x.git');
  });

  it('leaves scp-style remotes alone', () => {
    expect(stripUserinfo('git@host:me/cfg.git')).toBe('git@host:me/cfg.git');
  });
});
