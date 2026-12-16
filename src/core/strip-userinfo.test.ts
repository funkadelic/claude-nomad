import { describe, expect, it } from 'vitest';

import { stripUrlUserinfo, stripUserinfo } from './strip-userinfo.ts';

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
    for (const password of ["pa/s's", "p@s's"]) {
      expect(stripUserinfo(`access 'https://me:${password}@host/x.git/': bad`)).toBe(
        "access 'https://host/x.git/': bad",
      );
    }
  });

  it('leaves scp-style remotes alone', () => {
    expect(stripUserinfo('git@host:me/cfg.git')).toBe('git@host:me/cfg.git');
  });
});

describe('stripUrlUserinfo', () => {
  it.each([
    ['https://me:s3cret@host/x.git', 'https://host/x.git'],
    ["https://me:p'w@host/x.git", 'https://host/x.git'],
    ['https://me:p w@host/x.git', 'https://host/x.git'],
    ['https://me:p@ss@host/x.git', 'https://host/x.git'],
    ['https://me:pa/ss@host/x.git', 'https://host/x.git'],
    ['https://me:123/s3cret@host/x.git', 'https://host/x.git'],
    ['https://me:12#s3cret@host/x.git', 'https://host/x.git'],
    ['https://me:/s3cret@host/x.git', 'https://host/x.git'],
    ['https://tok/en@host/x.git', 'https://host/x.git'],
  ])('strips the credentials from %s', (url, clean) => {
    expect(stripUrlUserinfo(url)).toBe(clean);
  });

  it.each(['https://host/x.git', 'git@host:me/cfg.git', '/srv/git/cfg@home.git'])(
    'leaves %s as it is',
    (url) => {
      expect(stripUrlUserinfo(url)).toBe(url);
    },
  );
});
