// test/unit/cookie-utils.test.js - 引号感知 Cookie 解析/归一化/Set-Cookie 合并（2026-12-17，P1-2）
// 全离线纯函数测试（src/cookie.js）。
const test = require('node:test');
const assert = require('node:assert');
const c = require('../../src/cookie');

test('parseCookieHeader：引号内 ; / = 不拆，单引号与撇号不误伤，空值保留', () => {
  const pairs = c.parseCookieHeader('BDUSS=abc; bce-user-info="x;y=z"; empty=; nick=O\'Brien; raw=say "hi"');
  assert.deepEqual(pairs, [
    { name: 'BDUSS', value: 'abc' },
    { name: 'bce-user-info', value: 'x;y=z' },
    { name: 'empty', value: '' },
    { name: 'nick', value: "O'Brien" },
    { name: 'raw', value: 'say "hi"' },
  ]);
  // 只有「值首引号」才算开引号：值中间的引号不吞后面的 ;
  const p2 = c.parseCookieHeader('a=say "hi;there"; b=2');
  // 非值首引号不构成引用：按 ; 切开是预期
  assert.deepEqual(p2, [{ name: 'a', value: 'say "hi' }, { name: 'b', value: '2' }]);
});

test('splitCookieHeader：引号片段完整保留', () => {
  const parts = c.splitCookieHeader('a="1;2"; b=3; c=\'x;y\'');
  assert.deepEqual(parts.map((s) => s.trim()), ['a="1;2"', 'b=3', "c='x;y'"]);
});

test('unquoteValue：只剥成对且长度≥2 的外层引号', () => {
  assert.strictEqual(c.unquoteValue('"abc"'), 'abc');
  assert.strictEqual(c.unquoteValue("'abc'"), 'abc');
  assert.strictEqual(c.unquoteValue('"'), '"');
  assert.strictEqual(c.unquoteValue('"a'), '"a');
  assert.strictEqual(c.unquoteValue('say "hi"'), 'say "hi"');
  assert.strictEqual(c.unquoteValue(''), '');
});

test('parseCookieMap：同名首份生效（服务端同口径）', () => {
  const m = c.parseCookieMap('BAIDUID=first; BAIDUID=second; BDUSS=bd');
  assert.strictEqual(m.BAIDUID, 'first');
  assert.strictEqual(m.BDUSS, 'bd');
  assert.strictEqual(m.__proto__, undefined);
});

test('buildCookieHeader：域过滤 + 特殊字符加引号 + 无 hostname 全量', () => {
  const cookies = [
    { name: 'BAIDUID', value: 'abc', domain: '.baidu.com' },
    { name: 'other', value: '1', domain: '.example.com' },
    { name: 'quoted', value: 'a b', domain: '' },
    { name: 'wc', value: '"raw"', domain: '' },
  ];
  const h = c.buildCookieHeader(cookies, 'console.bce.baidu.com');
  assert.strictEqual(h, 'BAIDUID=abc; quoted="a b"; wc=\'"raw"\'');
  const all = c.buildCookieHeader(cookies, null);
  assert.ok(all.includes('other=1'));
  assert.strictEqual(c.buildCookieHeader([], 'x'), '');
});

test('normalizeCookie：去 Cookie: 前缀/换行/空片段，引号内分号不被破坏且幂等', () => {
  const raw = 'Cookie: BDUSS=abc;\n bce-user-info="x;y" ; ; c=2; ';
  const n = c.normalizeCookie(raw);
  assert.strictEqual(n, 'BDUSS=abc; bce-user-info="x;y"; c=2');
  assert.strictEqual(c.normalizeCookie(n), n);
});

test('mergeSetCookies：同名替换、新名追加、删除语义、多份同名清旧、引号值', () => {
  assert.strictEqual(
    c.mergeSetCookies('BDUSS=old; other=1', ['BDUSS=new; Path=/', 'added=2']),
    'BDUSS=new; other=1; added=2',
  );
  // Max-Age<=0 删除所有同名（不覆盖成空）
  assert.strictEqual(c.mergeSetCookies('BDUSS=a; other=1; BDUSS=b', ['BDUSS=; Max-Age=0']), 'other=1');
  // Expires 已过 = 删除；未过 = 保留
  const now = Date.parse('2026-12-17T00:00:00Z');
  assert.strictEqual(c.mergeSetCookies('a=1; b=2', ['a=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT'], now), 'b=2');
  assert.strictEqual(
    c.mergeSetCookies('a=1', ['a=3; Expires=Fri, 18 Dec 2026 00:00:00 GMT'], now),
    'a=3',
  );
  // 同名多份（多域）：替换首份并清其余，避免服务端按首份取旧值
  assert.strictEqual(c.mergeSetCookies('X=old; X=stale; y=1', ['X=new']), 'X=new; y=1');
  // Set-Cookie 值带引号且含分号
  assert.strictEqual(c.mergeSetCookies('a=1', ['bce-user-info="u;c"; Path=/']), 'a=1; bce-user-info="u;c"');
});

test('cookieValue/extractCsrfToken：bce-user-info 去引号', () => {
  assert.strictEqual(c.cookieValue('a=1; bce-user-info="tok-1"', 'bce-user-info'), 'tok-1');
  assert.strictEqual(c.extractCsrfToken('bce-user-info=tok-2'), 'tok-2');
  assert.strictEqual(c.extractCsrfToken('BDUSS=x'), '');
});

test('filterExpiredCookies / filterCookiesForHost', () => {
  const nowSec = 1000;
  const list = [
    { name: 'a', value: '1', expirationDate: 999 },
    { name: 'b', value: '2', expirationDate: 1001 },
    { name: 'c', value: '3' },
  ];
  assert.deepEqual(c.filterExpiredCookies(list, nowSec).map((x) => x.name), ['b', 'c']);
  const host = c.filterCookiesForHost([
    { name: 'x', domain: '.baidu.com' },
    { name: 'y', domain: '.example.com' },
    { name: 'z' },
  ], 'console.bce.baidu.com');
  assert.deepEqual(host.map((x) => x.name), ['x', 'z']);
});
