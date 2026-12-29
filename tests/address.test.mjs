import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {addressForInput} from '../extension/address.js';

test('smart input handles domains, paths, international names and explicit schemes',()=>{
  for (const [value, expected] of [
    ['  www.baidu.com  ','https://www.baidu.com/'],
    ['github.com','https://github.com/'],
    ['GitHub.com:443/User/Repo?a=b+c&Project=1#Files','https://github.com/User/Repo?a=b+c&Project=1#Files'],
    ['sub.example.org:8443?query=x#top','https://sub.example.org:8443/?query=x#top'],
    ['http://Example.COM:80/home','http://example.com/home'],
    ['HTTPS://example.com/abc','https://example.com/abc'],
    ['//example.com/path','https://example.com/path'],
    ['例子.测试/论文','https://xn--fsqu00a.xn--0zwm56d/%E8%AE%BA%E6%96%87'],
    ['http://intranet/home','http://intranet/home']
  ]) assert.equal(addressForInput(value),expected,value);
});

test('bare IP addresses and localhost use HTTP and respect explicit protocols',()=>{
  for (const [value, expected] of [
    ['LOCALHOST','http://localhost/'],
    ['localhost:8080','http://localhost:8080/'],
    ['192.168.1.1','http://192.168.1.1/'],
    ['127.0.0.1:3000/health','http://127.0.0.1:3000/health'],
    ['[::1]:8000/a','http://[::1]:8000/a'],
    ['https://[::1]:443','https://[::1]/'],
    ['https://localhost:3443','https://localhost:3443/']
  ]) assert.equal(addressForInput(value),expected,value);
});

test('ordinary queries, operators, email and regex input remain searches',()=>{
  for (const value of ['', '   ', 'github', '微分几何', '2026', 'a b', 'github.com issues',
    'site:example.com','filetype:pdf','name+tag@example.org','!github.com',"'example.org",
    '^example\\.org$', '\\.pdf$', '.*\\.org', 'https?://example\\.com', '(foo|bar).com',
    '[a-z]+', 'th i te', '财务 A+B & k=%s#片段?']) {
    assert.equal(addressForInput(value),'',value);
  }
});

test('unsafe or ambiguous addresses do not go to navigation or web search',()=>{
  for (const value of ['javascript:alert(1)','data:text/plain,secret','file:///tmp/a',
    'ftp://host','mailto:me@example.org','edge://history','custom+foo://site',
    'http:/broken','https:example.com','http:///site','https://','https://a b.com',
    'https://me:password@example.org','me:password@host/path','https://@host',
    'example.org\\path','https://host/a\\b','http://a\thost.test','localhost:invalid',
    'localhost:65536','example.org:-2','example.org:','example.org:0','[::1]:invalid',
    'https://.example.com','example..org','http://-wrong.test','https://%65xample.com',
    '127.1', '256.2.3.4', 'http://2130706433','0x7f.0.0.1','https://0x7f000001',
    '192.168.0.010', 'http://[::1']) {
    assert.equal(addressForInput(value),null,value);
  }
});
